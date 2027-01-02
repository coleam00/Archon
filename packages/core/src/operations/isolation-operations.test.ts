// @archon-test-isolated
import { setPlatformPolicies } from '../platforms/registry';
import { describe, test, expect, mock, beforeEach, spyOn } from 'bun:test';
import * as git from '@archon/git';
import type * as IsolationDb from '../db/isolation-environments';
import type * as Codebases from '../db/codebases';
import type * as CompletionChecks from '../services/cleanup/completion-checks';
import type * as Containers from '../services/cleanup/containers';
import type * as MergedSweep from '../services/cleanup/merged-sweep';
import type * as RemoveEnvironment from '../services/cleanup/remove-environment';
import type * as RunLock from '../services/cleanup/run-lock';
import type * as StaleVerdict from '../services/cleanup/stale-verdict';
import { IsolationFailure, type CheckoutHolder } from '@archon/isolation';

const isWorktreeRegisteredSpy = spyOn(git, 'isWorktreeRegistered');
beforeEach(() => {
  setPlatformPolicies([{ id: 'web', workspaceRetention: 'age-based' }]);
  isWorktreeRegisteredSpy.mockReset().mockResolvedValue(true);
});

// ---------------------------------------------------------------------------
// Mock modules before importing the module under test
// ---------------------------------------------------------------------------

const mockLstat = mock((_path: string): Promise<void> => Promise.resolve());
const realFsPromises = await import('node:fs/promises');

mock.module('node:fs/promises', () => ({
  ...realFsPromises,
  lstat: mockLstat,
}));

const mockListAllActiveWithCodebase = mock<typeof IsolationDb.listAllActiveWithCodebase>(() =>
  Promise.resolve([])
);
const mockListByCodebaseWithAge = mock<typeof IsolationDb.listByCodebaseWithAge>(() =>
  Promise.resolve([])
);
const mockListByCodebase = mock<typeof IsolationDb.listByCodebase>(() => Promise.resolve([]));
const mockListActive = mock<typeof IsolationDb.listActive>(() => Promise.resolve([]));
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
  listActive: mockListActive,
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
const sweepTipsReader: RunLock.RemoteTipsReader = async () => ({
  commits: [],
  branches: new Map(),
});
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
const mockJudgeSweptBranch = mock<typeof StaleVerdict.judgeSweptBranch>();
const mockJudgeStaleness = mock<typeof StaleVerdict.judgeStaleness>();
mock.module('../services/cleanup/stale-verdict', () => ({
  judgeSweptBranch: mockJudgeSweptBranch,
  judgeStaleness: mockJudgeStaleness,
}));
const mockRemoveEnvironment = mock<typeof RemoveEnvironment.removeEnvironment>();
const mockReadRetainedRemoteBranch = mock<typeof RemoveEnvironment.readRetainedRemoteBranch>();
const removal = await import('../services/cleanup/remove-environment');
mock.module('../services/cleanup/remove-environment', () => ({
  ...removal,
  removeEnvironment: mockRemoveEnvironment,
  readRetainedRemoteBranch: mockReadRetainedRemoteBranch,
}));
const mockGetCodebase = mock<typeof Codebases.getCodebase>();
const codebases = await import('../db/codebases');
mock.module('../db/codebases', () => ({ ...codebases, getCodebase: mockGetCodebase }));
const mockReadCompletionBlockers = mock<typeof CompletionChecks.readCompletionBlockers>();
const completionChecks = await import('../services/cleanup/completion-checks');
mock.module('../services/cleanup/completion-checks', () => ({
  ...completionChecks,
  readCompletionBlockers: mockReadCompletionBlockers,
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
const { completeBranch } = await import('./isolation-complete');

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

/** Stored paths an older version could leave; `.` names a directory that always exists. */
const RELATIVE_PATHS = ['code/broken', '.'];
const REPAIR = 'archon project move --project broken';

/** One active worktree each of a project stored at the relative path `stored` and a healthy one. */
function brokenThenHealthy(stored: string): ActiveEnv[] {
  return [
    makeActiveEnv({
      id: 'env-broken',
      codebase_id: 'broken',
      codebase_name: 'broken',
      codebase_default_cwd: stored,
    }),
    makeActiveEnv({ id: 'env-healthy', codebase_id: 'healthy', codebase_name: 'healthy' }),
  ];
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('listEnvironments', () => {
  beforeEach(() => {
    mockListAllActiveWithCodebase.mockReset();
    mockListByCodebaseWithAge.mockReset();
    mockLstat.mockReset();
    mockMarkDestroyed.mockClear();
    mockWithCheckoutRemoval.mockClear();
  });

  // A listing poll while a disk is unmounted must not erase a record from the report that
  // would release it.
  test('lists a record whose worktree is missing without inspecting or retiring it', async () => {
    mockListAllActiveWithCodebase.mockResolvedValueOnce([makeActiveEnv()]);
    const env = makeEnvWithAge({ id: 'env-gone', working_path: '/worktrees/gone' });
    mockListByCodebaseWithAge.mockResolvedValueOnce([env]);
    mockLstat.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));

    const [codebase] = await listEnvironments();

    expect(codebase?.environments).toEqual([env]);
    expect(mockLstat).not.toHaveBeenCalled();
    expect(mockWithCheckoutRemoval).not.toHaveBeenCalled();
  });

  test('names why cleanup keeps a record of an uninstalled chat platform', async () => {
    mockListAllActiveWithCodebase.mockResolvedValueOnce([makeActiveEnv()]);
    mockListByCodebaseWithAge.mockResolvedValueOnce([
      makeEnvWithAge({ created_by_platform: 'removed-chat' }),
    ]);
    const [codebase] = await listEnvironments();
    expect(codebase?.environments[0]?.cleanupSkipReason).toContain(
      "platform 'removed-chat' is not registered"
    );
  });

  test.each(RELATIVE_PATHS)('lists a project stored at %j with its repair', async stored => {
    mockListAllActiveWithCodebase.mockResolvedValueOnce(brokenThenHealthy(stored));
    mockListByCodebaseWithAge.mockImplementation(async id => [
      makeEnvWithAge({ id: `env-${id}`, codebase_id: id }),
    ]);

    const listed = await listEnvironments();

    expect(listed.map(({ codebaseId, environments }) => [codebaseId, environments[0]?.id])).toEqual(
      [
        ['broken', 'env-broken'],
        ['healthy', 'env-healthy'],
      ]
    );
    expect(listed[0]?.problem).toEqual({
      kind: 'relative_path',
      message: expect.stringContaining(REPAIR),
    });
    expect(listed[1]).not.toHaveProperty('problem');
    expect(mockLstat).not.toHaveBeenCalled();
  });

  // Containers have their own inventory; listing them here too counted them as worktrees.
  test('leaves containers out, and a project that has nothing else', async () => {
    mockListAllActiveWithCodebase.mockResolvedValueOnce([
      makeActiveEnv({ codebase_id: 'mixed' }),
      makeActiveEnv({ codebase_id: 'folder', provider: 'container' }),
    ]);
    mockListByCodebaseWithAge.mockImplementation(async id => [
      makeEnvWithAge({ id: `container-${id}`, provider: 'container', branch_name: '' }),
      ...(id === 'mixed' ? [makeEnvWithAge({ id: 'worktree-mixed' })] : []),
    ]);

    const listed = await listEnvironments();

    expect(
      listed.map(({ codebaseId, environments }) => [codebaseId, environments.map(e => e.id)])
    ).toEqual([['mixed', ['worktree-mixed']]]);
  });

  test.each(RELATIVE_PATHS)(
    'keeps the repair of a project stored at %j that has only containers',
    async stored => {
      mockListAllActiveWithCodebase.mockResolvedValueOnce([
        makeActiveEnv({
          codebase_id: 'broken',
          codebase_name: 'broken',
          codebase_default_cwd: stored,
          provider: 'container',
        }),
      ]);
      mockListByCodebaseWithAge.mockResolvedValueOnce([makeEnvWithAge({ provider: 'container' })]);

      const [codebase] = await listEnvironments();

      expect(codebase?.environments).toEqual([]);
      expect(codebase?.problem?.message).toContain(REPAIR);
    }
  );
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
      {
        codebaseId: 'cb-1',
        name: 'test-project',
        repositoryUrl: 'https://github.com/owner/repo',
        defaultCwd: '/gone',
      },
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
      notes: [],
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

  // On releaseGone a relative path that looks missing would release the project's records.
  test.each(RELATIVE_PATHS)('never sweeps a project stored at %j', async stored => {
    mockListAllActiveWithCodebase.mockResolvedValueOnce(brokenThenHealthy(stored));

    const { projects, totals } = await sweepMergedCleanup({ releaseGone: true });

    expect(projects).toMatchObject([
      { codebaseId: 'broken', kind: 'failed', error: expect.stringContaining(REPAIR) },
      { codebaseId: 'healthy', kind: 'swept' },
    ]);
    expect(mockCleanupMergedWorktrees.mock.calls.map(([id]) => id)).toEqual(['healthy']);
    expect(totals.failed).toBe(1);
  });

  test("counts a gone repository's records as not checked, or by what releasing did", async () => {
    codebases('gone');
    mockCleanupMergedWorktrees.mockResolvedValueOnce({
      kind: 'repository-gone',
      released: false,
      reason: '/repo does not exist; its environments were not checked',
      release: { operation: 'isolationCleanupMerged', input: { releaseGone: true } },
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
  const ENOENT = () => Object.assign(new Error('missing'), { code: 'ENOENT' });
  /** `lstat` finds every path but these. */
  function missing(...paths: string[]): void {
    mockLstat.mockImplementation(async (path: string) => {
      if (paths.includes(path)) throw ENOENT();
    });
  }

  beforeEach(() => {
    mockListAllActiveWithCodebase.mockReset();
    mockListAllActiveWithCodebase.mockResolvedValue([makeActiveEnv()]);
    mockListByCodebaseWithAge.mockReset();
    mockListByCodebaseWithAge.mockResolvedValue([]);
    mockLstat.mockReset();
    missing();
    mockMarkDestroyed.mockClear();
    mockWithCheckoutRemoval.mockClear();
    holder = null;
    mockFindStaleEnvironments.mockReset();
    mockFindStaleEnvironments.mockResolvedValue([stale]);
    mockJudgeSweptBranch.mockReset();
    mockJudgeSweptBranch.mockResolvedValue({
      kind: 'unmerged',
      lookedIn: [],
      unread: [],
      unlanded: [],
    });
    mockJudgeStaleness.mockReset();
    mockJudgeStaleness.mockResolvedValue({ kind: 'stale' });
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

  /** The one project's report. */
  async function sweptProject(days = 7) {
    const result = await sweepStaleCleanup(days);
    const [project] = result.projects;
    if (project === undefined) throw new Error('no project reported');
    return { project, totals: result.totals };
  }

  test('decides each worktree against the days it swept with, and reaps its containers by them', async () => {
    mockFindStaleEnvironments.mockResolvedValueOnce([
      stale,
      makeActiveEnv({ id: 'env-container', provider: 'container' }),
    ]);

    const { totals } = await sweptProject(3);

    expect(mockFindStaleEnvironments).toHaveBeenCalledWith(3);
    expect(mockCheckRemoval).toHaveBeenCalledTimes(1);
    expect(mockCheckRemoval).toHaveBeenCalledWith(stale, '/repo', {
      kind: 'stale',
      staleDays: 3,
      remoteTips: sweepTipsReader,
    });
    expect(mockRemoveEnvironment).toHaveBeenCalledWith(stale, { release: freeRemoval.release });
    expect(mockReapContainerEnvironments).toHaveBeenCalledWith(3, 'cb-1');
    expect(totals).toEqual({ cleaned: 1, skipped: 0, failed: 0, notChecked: 0 });
  });

  test('keeps a worktree the shared judgment keeps, before any removal check', async () => {
    mockJudgeStaleness.mockResolvedValueOnce({ kind: 'kept', reason: 'PR is open' });

    const { project, totals } = await sweptProject();

    expect(project.worktrees).toMatchObject([{ outcome: 'skipped', reason: 'PR is open' }]);
    expect(mockCheckRemoval).not.toHaveBeenCalled();
    expect(mockRemoveEnvironment).not.toHaveBeenCalled();
    expect(totals).toEqual({ cleaned: 0, skipped: 1, failed: 0, notChecked: 0 });
  });

  test('reports a judgment that failed, never as age, and goes on to the next', async () => {
    mockFindStaleEnvironments.mockResolvedValueOnce([stale, stale]);
    mockJudgeSweptBranch.mockRejectedValueOnce(new Error('fetch failed'));

    const { project, totals } = await sweptProject();

    expect(project.worktrees).toMatchObject([
      { outcome: 'failed', reason: 'fetch failed' },
      { outcome: 'cleaned' },
    ]);
    expect(mockRemoveEnvironment).toHaveBeenCalledTimes(1);
    expect(totals).toEqual({ cleaned: 1, skipped: 0, failed: 1, notChecked: 0 });
  });

  test('keeps a worktree the check blocks, or the removal claim refuses or holds', async () => {
    mockFindStaleEnvironments.mockResolvedValueOnce([stale, stale]);
    mockCheckRemoval.mockResolvedValueOnce({
      blocker: { reason: 'uncommitted_changes', display: 'has uncommitted changes' },
    });
    mockRemoveEnvironment.mockResolvedValueOnce({
      outcome: { kind: 'refused', work: 'status', reason: 'has uncommitted changes' },
      worktreeRemoved: false,
      branchDeleted: false,
      warnings: [],
    });

    const { project, totals } = await sweptProject();

    expect(mockRemoveEnvironment).toHaveBeenCalledTimes(1);
    expect(project.worktrees).toMatchObject([
      { outcome: 'skipped', reason: 'has uncommitted changes' },
      { outcome: 'skipped', reason: 'has uncommitted changes' },
    ]);
    expect(totals).toEqual({ cleaned: 0, skipped: 2, failed: 0, notChecked: 0 });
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

    const { project, totals } = await sweptProject();

    expect(project.worktrees).toMatchObject([
      { outcome: 'failed', reason: 'rev-list failed' },
      {
        outcome: 'failed',
        reason: 'filesystem removal incomplete; environment remains active',
        warnings: ['Retained directory'],
      },
      { outcome: 'cleaned' },
    ]);
    expect(totals).toEqual({ cleaned: 1, skipped: 0, failed: 2, notChecked: 0 });
  });

  test('a failed check says what to do about a directory Git no longer tracks', async () => {
    mockFindStaleEnvironments.mockResolvedValueOnce([stale]);
    mockCheckRemoval.mockRejectedValueOnce(new Error('fatal: not a git repository'));
    isWorktreeRegisteredSpy.mockResolvedValue(false);

    expect((await sweptProject()).project.worktrees).toMatchObject([
      {
        outcome: 'failed',
        reason: `fatal: not a git repository. Archon keeps the directory at ${stale.working_path} because it cannot verify it as its worktree: check it, and if nothing in it is needed, delete it by hand and the next cleanup clears the environment.`,
      },
    ]);
  });

  test('counts container failures with the worktrees', async () => {
    mockFindStaleEnvironments.mockResolvedValueOnce([]);
    mockReapContainerEnvironments.mockResolvedValueOnce({
      removed: ['c-1'],
      skipped: [{ id: 'c-2', reason: 'run run-1 is paused' }],
      errors: [{ id: 'c-3', error: 'docker rm failed' }],
    });
    expect((await sweptProject()).totals).toEqual({
      cleaned: 1,
      skipped: 1,
      failed: 1,
      notChecked: 0,
    });
  });

  test('a project that stops keeps what it already did in its report, and the next is swept', async () => {
    mockListAllActiveWithCodebase.mockResolvedValueOnce([
      makeActiveEnv({ codebase_id: 'unreadable' }),
      makeActiveEnv({ codebase_id: 'no-docker' }),
      makeActiveEnv({ codebase_id: 'cb-1' }),
    ]);
    mockListByCodebaseWithAge.mockImplementation(async id => {
      if (id === 'unreadable') throw new Error('cannot read records');
      if (id === 'no-docker')
        return [makeEnvWithAge({ id: 'env-ghost', working_path: '/w/ghost' })];
      return [];
    });
    missing('/w/ghost');
    mockFindStaleEnvironments.mockResolvedValueOnce([
      makeActiveEnv({ id: 'env-old', codebase_id: 'no-docker' }),
      stale,
    ]);
    mockReapContainerEnvironments.mockImplementation(async (_days, id) => {
      if (id === 'no-docker') throw new Error('docker unavailable');
      return { removed: [], skipped: [], errors: [] };
    });

    const { projects, totals } = await sweepStaleCleanup(7);

    expect(projects).toMatchObject([
      { codebaseId: 'unreadable', error: 'cannot read records', worktrees: [] },
      // Its ghost retirement and its worktree removal happened before the reap failed.
      {
        codebaseId: 'no-docker',
        error: 'docker unavailable',
        ghostsReconciled: 1,
        worktrees: [{ envId: 'env-old', outcome: 'cleaned' }],
      },
      { codebaseId: 'cb-1', worktrees: [{ envId: 'env-stale', outcome: 'cleaned' }] },
    ]);
    expect(projects[2]?.error).toBeUndefined();
    expect(totals).toEqual({ cleaned: 2, skipped: 0, failed: 2, notChecked: 0 });
  });

  test.each(RELATIVE_PATHS)('leaves a project stored at %j alone, containers too', async stored => {
    const [broken, healthy] = brokenThenHealthy(stored);
    mockListAllActiveWithCodebase.mockResolvedValueOnce([broken, healthy]);
    // Unguarded, the broken project's record would be retired as a ghost.
    mockListByCodebaseWithAge.mockImplementation(async id =>
      id === 'broken' ? [makeEnvWithAge({ id: 'env-broken', working_path: '/w/ghost' })] : []
    );
    missing('/w/ghost');
    mockFindStaleEnvironments.mockResolvedValueOnce([broken, healthy]);

    const { projects, totals } = await sweepStaleCleanup(7);

    expect(projects).toMatchObject([
      {
        codebaseId: 'broken',
        error: expect.stringContaining(REPAIR),
        ghostsReconciled: 0,
        worktrees: [],
      },
      { codebaseId: 'healthy', worktrees: [{ envId: 'env-healthy', outcome: 'cleaned' }] },
    ]);
    expect(mockLstat.mock.calls.map(([path]) => path)).not.toContain(stored);
    expect(mockWithCheckoutRemoval).not.toHaveBeenCalled();
    expect(mockCheckRemoval.mock.calls.map(([env, repo]) => [env.id, repo])).toEqual([
      ['env-healthy', '/repo'],
    ]);
    expect(mockReapContainerEnvironments.mock.calls).toEqual([[7, 'healthy']]);
    expect(totals).toEqual({ cleaned: 1, skipped: 0, failed: 1, notChecked: 0 });
  });

  // Age says nothing about whether a disk is unplugged: only the merged cleanup releases
  // a gone repository's records, and only on releaseGone.
  test("keeps and reports a gone repository's records, and still reaps its containers", async () => {
    mockListByCodebaseWithAge.mockResolvedValueOnce([
      makeEnvWithAge({ id: 'env-gone', branch_name: 'gone', working_path: '/w/gone' }),
      makeEnvWithAge({ id: 'env-c', provider: 'container', working_path: '/c' }),
    ]);
    missing('/repo', '/w/gone');
    mockFindStaleEnvironments.mockResolvedValueOnce([
      makeActiveEnv({ id: 'env-gone', working_path: '/w/gone' }),
    ]);

    const { project, totals } = await sweptProject();

    expect(project).toMatchObject({
      repositoryGone: {
        reason: '/repo does not exist; its environments were not checked',
        release: { operation: 'isolationCleanupMerged', input: { releaseGone: true } },
        environments: [{ branchName: 'gone', workingPath: '/w/gone' }],
      },
      ghostsReconciled: 0,
      worktrees: [],
    });
    expect(mockWithCheckoutRemoval).not.toHaveBeenCalled();
    expect(mockCheckRemoval).not.toHaveBeenCalled();
    expect(mockReapContainerEnvironments).toHaveBeenCalledWith(7, 'cb-1');
    expect(totals.notChecked).toBe(1);
  });

  test('names the failed run whose lock the age released', async () => {
    mockCheckRemoval.mockResolvedValueOnce({
      ...freeRemoval,
      released: { runId: 'run-failed-1', reason: 'stale' },
    });
    expect((await sweptProject()).project.worktrees[0]).toMatchObject({
      outcome: 'cleaned',
      released: { runId: 'run-failed-1', reason: 'stale' },
    });
  });

  test('never removes a ghost a candidate read before its retirement would have named', async () => {
    const ghost = makeEnvWithAge({ id: 'env-ghost', working_path: '/w/ghost' });
    mockListByCodebaseWithAge.mockResolvedValueOnce([ghost]);
    missing('/w/ghost');
    // The candidate read names the ghost until its retirement has run.
    mockFindStaleEnvironments.mockImplementation(async () =>
      mockMarkDestroyed.mock.calls.some(([id]) => id === 'env-ghost')
        ? []
        : [makeActiveEnv({ id: 'env-ghost', working_path: '/w/ghost' })]
    );

    const { project } = await sweptProject();

    expect(project.ghostsReconciled).toBe(1);
    expect(mockCheckRemoval).not.toHaveBeenCalled();
    expect(mockRemoveEnvironment).not.toHaveBeenCalled();
  });

  test('names a record kept for an unregistered platform', async () => {
    mockFindStaleEnvironments.mockResolvedValueOnce([]);
    mockListByCodebaseWithAge.mockResolvedValueOnce([
      makeEnvWithAge({ branch_name: 'orphaned', created_by_platform: 'removed-chat' }),
    ]);
    expect((await sweptProject()).project.unknownPlatform).toEqual([
      { branchName: 'orphaned', reason: expect.stringContaining("platform 'removed-chat'") },
    ]);
  });

  // Ghosting a row a run can still claim would invalidate its resume handle.
  test('leaves a missing worktree active when a run can still claim it', async () => {
    mockFindStaleEnvironments.mockResolvedValueOnce([]);
    mockListByCodebaseWithAge.mockResolvedValueOnce([
      makeEnvWithAge({ id: 'env-owned', working_path: '/w/owned' }),
    ]);
    missing('/w/owned');
    holder = {
      reason: 'live_run',
      display: 'run run-abcd is failed',
      runId: 'run-abcdef12',
      runStatus: 'failed',
    };

    expect((await sweptProject()).project.ghostsReconciled).toBe(0);
    expect(mockMarkDestroyed).not.toHaveBeenCalled();
  });
});

describe('completeBranch', () => {
  const row = makeActiveEnv({ id: 'env-c', branch_name: 'done', working_path: '/w/done' });
  const { codebase_default_cwd, codebase_name, codebase_repository_url, ...stored } = row;
  const selected = { ...stored, codebase_default_cwd };
  const removed: RemoveEnvironment.RemoveEnvironmentResult = {
    outcome: { kind: 'removed' },
    worktreeRemoved: true,
    branchDeleted: true,
    warnings: [],
  };

  beforeEach(() => {
    mockListActive.mockReset().mockResolvedValue([stored]);
    mockGetCodebase.mockReset().mockResolvedValue({
      id: 'cb-1',
      name: codebase_name,
      kind: 'repo',
      default_cwd: codebase_default_cwd,
      storage_key: null,
      repository_url: codebase_repository_url,
      default_branch: 'main',
      ai_assistant_type: null,
      commands: {},
      created_at: new Date(),
      updated_at: new Date(),
    });
    mockReadCompletionBlockers.mockReset().mockResolvedValue({ blockers: [], notes: ['a note'] });
    mockRemoveEnvironment.mockReset().mockResolvedValue(removed);
    mockReadRetainedRemoteBranch.mockReset().mockResolvedValue(null);
  });

  test('removes the selected worktree and local branch, with no note when no remote branch is kept', async () => {
    expect(await completeBranch({ branch: 'done' })).toEqual({
      ok: true,
      result: {
        branch: 'done',
        codebaseId: 'cb-1',
        workingPath: '/w/done',
        branchDeleted: true,
        warnings: [],
        notes: ['a note'],
      },
    });
    expect(mockRemoveEnvironment).toHaveBeenCalledWith(selected, {
      discardUncommittedWork: false,
      overrideHolders: false,
      deleteLocalBranch: true,
    });
    expect(mockReadRetainedRemoteBranch).toHaveBeenCalledWith(codebase_default_cwd, 'done');
  });

  test('reports a kept remote branch as a note after the checks own notes, not a warning', async () => {
    mockReadRetainedRemoteBranch.mockResolvedValueOnce("Remote branch 'origin/done' kept");
    const outcome = await completeBranch({ branch: 'done' });
    expect(outcome.ok ? outcome.result : undefined).toMatchObject({
      warnings: [],
      notes: ['a note', "Remote branch 'origin/done' kept"],
    });
  });

  test('refuses what the checks find, listing every blocker, and removes nothing', async () => {
    mockReadCompletionBlockers.mockResolvedValueOnce({
      blockers: [
        { reason: 'uncommitted_work', message: 'uncommitted changes in worktree' },
        { reason: 'unique_commits', message: '2 commit(s) unique to this branch' },
      ],
      notes: [],
    });
    const outcome = await completeBranch({ branch: 'done' });
    expect(outcome).toEqual({
      ok: false,
      refusal: {
        code: 'completion_blocked',
        message:
          'Completing done is blocked:\n- uncommitted changes in worktree\n- 2 commit(s) unique to this branch\nPass force to remove anyway.',
        blockers: [
          { reason: 'uncommitted_work', message: 'uncommitted changes in worktree' },
          { reason: 'unique_commits', message: '2 commit(s) unique to this branch' },
        ],
      },
    });
    expect(mockRemoveEnvironment).not.toHaveBeenCalled();
  });

  test('force skips the checks and overrides uncommitted work and holders', async () => {
    expect((await completeBranch({ branch: 'done', force: true })).ok).toBe(true);
    expect(mockReadCompletionBlockers).not.toHaveBeenCalled();
    expect(mockRemoveEnvironment).toHaveBeenCalledWith(selected, {
      discardUncommittedWork: true,
      overrideHolders: true,
      deleteLocalBranch: true,
    });
  });

  test.each([
    { name: 'no environment', active: [], code: 'unknown_branch' },
    {
      name: 'several environments',
      active: [stored, { ...stored, id: 'env-other', codebase_id: 'cb-2' }],
      code: 'branch_ambiguous',
    },
    { name: 'a container', active: [{ ...stored, provider: 'container' }], code: 'not_a_worktree' },
  ])('refuses $name, forced or not, before reading anything else', async ({ active, code }) => {
    for (const force of [undefined, true] as const) {
      mockListActive.mockResolvedValueOnce(active);
      const outcome = await completeBranch({ branch: 'done', ...(force ? { force } : {}) });
      expect(outcome.ok ? undefined : outcome.refusal.code).toBe(code);
    }
    expect(mockReadCompletionBlockers).not.toHaveBeenCalled();
    expect(mockRemoveEnvironment).not.toHaveBeenCalled();
  });

  test('refuses a branch whose codebase is gone as unknown', async () => {
    mockGetCodebase.mockResolvedValueOnce(null);
    const outcome = await completeBranch({ branch: 'done', force: true });
    expect(outcome.ok ? undefined : outcome.refusal.code).toBe('unknown_branch');
    expect(mockRemoveEnvironment).not.toHaveBeenCalled();
  });

  test.each<{ outcome: RemoveEnvironment.RemovalOutcome; refusal: object }>([
    {
      outcome: { kind: 'refused', work: 'status', reason: 'has uncommitted changes' },
      refusal: {
        code: 'completion_blocked',
        blockers: [{ reason: 'uncommitted_work', message: 'worktree has uncommitted changes' }],
      },
    },
    {
      outcome: { kind: 'held', reason: 'run run-live is running; checkout kept' },
      refusal: {
        code: 'completion_blocked',
        blockers: [{ reason: 'held', message: 'run run-live is running; checkout kept' }],
      },
    },
    {
      outcome: { kind: 'refused', reason: 'already destroyed' },
      refusal: { code: 'unknown_branch' },
    },
    {
      outcome: {
        kind: 'refused',
        reason: "platform 'gone' is not registered; workspace kept (plugin may have been removed)",
      },
      refusal: { code: 'not_removable', message: expect.stringContaining("platform 'gone'") },
    },
  ])('refuses a removal that kept the checkout: $outcome.reason', async ({ outcome, refusal }) => {
    mockRemoveEnvironment.mockResolvedValueOnce({
      outcome,
      worktreeRemoved: false,
      branchDeleted: false,
      warnings: [],
    });
    expect(await completeBranch({ branch: 'done' })).toEqual({
      ok: false,
      refusal: expect.objectContaining(refusal),
    });
  });

  // The provider's ownership proof is an ownership check force never overrides: a refusal,
  // not a fault. Any other throw stays a throw.
  test('refuses a checkout whose ownership cannot be proved, forced or not', async () => {
    const unproven = new IsolationFailure(
      'ownership_unverified',
      'Cannot verify worktree ownership at /w/done: canonical repository and creation proof are required; retained for operator inspection'
    );
    for (const force of [undefined, true] as const) {
      mockRemoveEnvironment.mockRejectedValueOnce(unproven);
      expect(await completeBranch({ branch: 'done', ...(force ? { force } : {}) })).toEqual({
        ok: false,
        refusal: {
          code: 'not_removable',
          message: expect.stringContaining(unproven.message),
        },
      });
    }
    mockRemoveEnvironment.mockRejectedValueOnce(new Error('git exploded'));
    await expect(completeBranch({ branch: 'done' })).rejects.toThrow('git exploded');
  });

  test('refuses an incomplete removal as failed, saying what was already done', async () => {
    mockRemoveEnvironment.mockResolvedValueOnce({
      outcome: {
        kind: 'incomplete',
        reason: 'filesystem removal incomplete; environment remains active',
      },
      worktreeRemoved: true,
      branchDeleted: null,
      warnings: ['could not prune'],
    });
    expect(await completeBranch({ branch: 'done' })).toEqual({
      ok: false,
      refusal: {
        code: 'removal_incomplete',
        message:
          'Completing done did not finish: its worktree was removed but the directory is not clean, and its local branch was not attempted. Its registration stays active. Once nothing is left at /w/done, completing it again finishes the removal. Warnings: could not prune.',
      },
    });
  });
});
