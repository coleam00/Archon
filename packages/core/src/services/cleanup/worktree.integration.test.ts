// @archon-test-isolated
// @archon-test-scheduled
/**
 * Real Git and a real SQLite database: abandonment removes the worktree a run
 * created, with force, and keeps its branch unless it never left its start point. Runs in its own `bun test`
 * invocation (declared by @archon-test-isolated) because it mock.module's the DB connection.
 */
import type { OperatorDeps } from '../../operations/operator-operations';
import { MODEL_SURFACES } from '../../operations/model-surfaces';
import type { OperationToolReply } from '../../orchestrator/operation-tools';
import { setPlatformPolicies } from '../../platforms/registry';
import { depsWith, operatorDepsWith } from '../../test/operator-deps';
import * as gitModule from '@archon/git';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from 'bun:test';
import {
  chmod,
  cp,
  symlink,
  mkdtemp,
  mkdir,
  realpath,
  writeFile,
  readFile,
  rm,
} from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { removeTempTree, trackTempRoots } from '@archon/paths/test-utils';
import {
  getGitCheckoutIdentity,
  getWorktreeBase,
  readWorktreeLock,
  toRepoPath,
  toBranchName,
} from '@archon/git';
import {
  WorktreeProvider,
  WorktreeRegistrationChangedError,
  WorktreeRemovalInProgressError,
  WORKTREE_REMOVAL_OWNER,
  configureIsolation,
  getIsolationProvider,
  worktreeRegistrationMetadata,
} from '@archon/isolation';
import { WORKTREE_BASE_BRANCH } from '@archon/isolation/types';
import type { IsolationEnvironmentRow, IIsolationStore } from '@archon/isolation';
import type { BranchPullRequests } from '@archon/workflows/pull-request-read';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { setLogLevel } from '@archon/paths';

setLogLevel('silent');
// Worktree creation waits up to a second for the clock to pass before refreshing the index,
// a speedup for later `git status` calls that changes nothing these tests observe.
spyOn(gitModule, 'refreshWorktreeIndex').mockResolvedValue(undefined);
const { SqliteAdapter, sqliteDialect } = await import('../../db/adapters/sqlite');
const db = new SqliteAdapter(':memory:');
const connection = await import('../../db/connection');
mock.module('../../db/connection', () => ({
  // The operator table, which the chat tool's call loads, links more of it than these tests use.
  ...connection,
  pool: db,
  getDatabase: () => db,
  getDialect: () => sqliteDialect,
  getDatabaseType: () => 'sqlite',
}));
const isolationDb = await import('../../db/isolation-environments');
const metadataMerge = await import('../../db/metadata-merge');
const envUsersDb = await import('../../db/isolation-env-users');
const { claimPendingWorkflowRun } = await import('../../db/workflows');
const { onConversationClosed, runScheduledCleanup } = await import('../cleanup-service');
const { cleanupMergedWorktrees } = await import('./merged-sweep');
const { NO_MERGE_REMOTE_REASON } = await import('./merge-verdict');
/** The merged sweep on a checkout that exists: what it swept. */
async function sweepMerged(
  ...args: Parameters<typeof cleanupMergedWorktrees>
): Promise<import('./reports').CleanupOperationResult> {
  const outcome = await cleanupMergedWorktrees(...args);
  if (outcome.kind !== 'swept') throw new Error(`Expected a swept outcome, got ${outcome.kind}`);
  return outcome.result;
}
const { readRetainedRemoteBranch, removeEnvironment } = await import('./remove-environment');
const { checkRemoval } = await import('./run-lock');
const { completeBranch } = await import('../../operations/isolation-complete');
const { sweepStaleCleanup } = await import('../../operations/isolation-operations');
const { assessCompletedRunWorktree, reclaimRunWorktree, releaseCompletedRunWorktree } =
  await import('./run-worktree');
const codebaseDb = await import('../../db/codebases');
const { setBranchPullRequestSource } = await import('../branch-pull-requests');

/** What the forge answers about every branch, until the next test. */
const forgeAnswers = (answer: BranchPullRequests): void => {
  setBranchPullRequestSource(() => async () => answer);
};

/** Bind a chat conversation to `envId`, as the drain does for a start that names one. */
async function bindConversation(envId: string, workingPath: string): Promise<void> {
  const conversationId = randomUUID();
  await db.query(
    `INSERT INTO remote_agent_conversations
      (id, platform_type, platform_conversation_id, codebase_id, isolation_env_id, cwd)
     VALUES ($1, 'slack', $1, $2, $3, $4)`,
    [conversationId, codebaseId, envId, workingPath]
  );
}

async function git(path: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(['git', '-C', path, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env },
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code) throw new Error(err);
  return out.trim();
}

async function initRepo(path: string): Promise<void> {
  await mkdir(path);
  await git(path, 'init', '-q', '-b', 'main');
  await git(path, 'config', 'user.name', 'Test');
  await git(path, 'config', 'user.email', 'test@example.com');
  await git(path, 'config', 'commit.gpgsign', 'false');
}

/** Insert a run that uses `path`, as a run reusing the checkout would. */
async function seedRunAt(
  path: string | null,
  status: string,
  project: string | null = codebaseId
): Promise<string> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
     VALUES ($1, 'cli', $1)`,
    [id]
  );
  await db.query(
    `INSERT INTO remote_agent_workflow_runs
       (id, conversation_id, workflow_name, user_message, status, metadata, codebase_id, working_path)
     VALUES ($1, $1, 'test-wf', 'test', $2, '{}', $3, $4)`,
    [id, status, project, path]
  );
  return id;
}

/**
 * A completed run on an item with an open ask, whose handoff names this checkout. `asking`
 * is an existing run to record it on, else a new one.
 */
async function seedOpenAsks(asking?: string): Promise<string> {
  const runId = asking ?? (await seedRunAt(null, 'completed'));
  const itemId = randomUUID();
  await db.query(
    "INSERT INTO remote_agent_items (id, project_key, key) VALUES ($1, 'acme/web', $2)",
    [itemId, `issue-${itemId}`]
  );
  const { rows } = await db.query<{ metadata: string }>(
    'SELECT metadata FROM remote_agent_workflow_runs WHERE id = $1',
    [runId]
  );
  await db.query(
    'UPDATE remote_agent_workflow_runs SET item_id = $1, metadata = $2 WHERE id = $3',
    [
      itemId,
      JSON.stringify({
        ...(JSON.parse(rows[0]?.metadata ?? '{}') as Record<string, unknown>),
        asks_checkout: {
          handoff: { runId, branch: env.branch_name, commit: cutFrom },
          worktree: env.working_path,
        },
      }),
      runId,
    ]
  );
  await db.query(
    `INSERT INTO remote_agent_item_asks (item_id, run_id, workflow_name, position, ask)
     VALUES ($1, $2, 'asking', 0, '{}')`,
    [itemId, runId]
  );
  return runId;
}

/**
 * Runs `seed` once, around the write that claims the checkout for removal: before it, a
 * holder that appears after a route's own pre-check; after it, one that appears while the
 * claim is held. The claim is a `mergeMetadata` call, which runs in its own transaction, so
 * it is met there: a seed cannot write inside it.
 */
function holderAtClaim(
  seed: () => Promise<unknown>,
  moment: 'before' | 'after' = 'before'
): { mockRestore(): void } {
  const merge = metadataMerge.mergeMetadata;
  let fired = false;
  return spyOn(metadataMerge, 'mergeMetadata').mockImplementation(async (...args) => {
    const [target, , params] = args;
    const claims =
      target.table === 'remote_agent_isolation_environments' &&
      params.some(param => typeof param === 'string' && param.includes(WORKTREE_REMOVAL_OWNER));
    if (fired || !claims) return merge(...args);
    fired = true;
    if (moment === 'before') await seed();
    const result = await merge(...args);
    if (moment === 'after') await seed();
    return result;
  });
}

const track = trackTempRoots();
const originalGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
let root: string;
let repo: string;
let codebaseId: string;
let env: IsolationEnvironmentRow;
let run: WorkflowRun;
let store: IIsolationStore;
let provider: WorktreeProvider;
/** The commit the fixture's branch was cut from. */
let cutFrom: string;
/** Record on the run the start point the isolation step records for a branch it cut. */
const recordStartPoint = (): void => {
  run.checkout_baseline = {
    kind: 'git',
    sampledAt: new Date().toISOString(),
    commit: cutFrom,
    tree: null,
    worktree: { status: 'clean' },
    cutFromCommit: cutFrom,
  };
};
const branchExists = async (name: string): Promise<boolean> =>
  (await git(repo, 'branch', '--list', name)) !== '';
const request = () => ({
  canonicalRepoPath: toRepoPath(repo),
  codebaseId,
  project: { name: 'test/repo', storage_key: null, repository_url: null },
  workflowType: 'task' as const,
  identifier: 'release',
});
const status = async () => (await isolationDb.getById(env.id))?.status;

test.each(['replacement', 'partial', 'dirty'] as const)(
  'conversation close retains references and reports %s cleanup failure',
  async mode => {
    const conversationId = randomUUID();
    await db.query(
      `INSERT INTO remote_agent_conversations
        (id, platform_type, platform_conversation_id, codebase_id, isolation_env_id, cwd)
       VALUES ($1, 'github', $1, $2, $3, $4)`,
      [conversationId, codebaseId, env.id, env.working_path]
    );
    if (mode === 'replacement') {
      await git(repo, 'worktree', 'remove', env.working_path);
      await git(root, 'clone', '-q', repo, env.working_path);
    } else if (mode === 'dirty') {
      await writeFile(join(env.working_path, 'file'), 'operator edits');
    }
    const partial =
      mode === 'partial'
        ? spyOn(getIsolationProvider(), 'destroy').mockResolvedValue({
            worktreeRemoved: true,
            directoryClean: false,
            branchDeleted: null,
            warnings: ['Retained directory'],
          })
        : undefined;
    try {
      await expect(onConversationClosed('github', conversationId)).rejects.toThrow();
    } finally {
      partial?.mockRestore();
    }
    const { rows } = await db.query<{ isolation_env_id: string; cwd: string }>(
      'SELECT isolation_env_id, cwd FROM remote_agent_conversations WHERE id = $1',
      [conversationId]
    );
    expect(rows[0]).toEqual({ isolation_env_id: env.id, cwd: env.working_path });
    expect(await status()).toBe('active');
    expect(await readFile(join(env.working_path, 'file'), 'utf8')).toBe(
      mode === 'dirty' ? 'operator edits' : 'original'
    );
  }
);

test.each(['active', 'destroyed'] as const)(
  'conversation close clears references after cleanup of a %s environment',
  async initialStatus => {
    const conversationId = randomUUID();
    await db.query(
      `INSERT INTO remote_agent_conversations
        (id, platform_type, platform_conversation_id, codebase_id, isolation_env_id, cwd)
       VALUES ($1, 'github', $1, $2, $3, $4)`,
      [conversationId, codebaseId, env.id, env.working_path]
    );
    if (initialStatus === 'destroyed') await removeEnvironment(env);

    await onConversationClosed('github', conversationId);

    const { rows } = await db.query<{ isolation_env_id: string | null; cwd: string | null }>(
      'SELECT isolation_env_id, cwd FROM remote_agent_conversations WHERE id = $1',
      [conversationId]
    );
    expect(rows[0]).toEqual({ isolation_env_id: null, cwd: null });
    expect(await status()).toBe('destroyed');
    expect(existsSync(env.working_path)).toBe(false);
  }
);

/**
 * Building the repository, its remote and the run's worktree costs dozens of Git processes,
 * so it happens once. Each test gets a copy of that tree restored at the same path (Git
 * records worktree links as absolute paths) and an emptied database.
 */
let base: string;
let template: string;
let created: Awaited<ReturnType<WorktreeProvider['create']>>;
/** The fixture worktree's creation proof, read once it is known to be a fresh creation. */
let creationId: string;
const worktreeConfig = async () => ({
  baseBranch: toBranchName('main'),
  remote: 'upstream',
  path: '.worktrees',
});
const copyTree = (from: string, to: string) =>
  cp(from, to, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });

async function emptyDatabase(): Promise<void> {
  const { rows } = await db.query<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
  );
  await db.query('PRAGMA foreign_keys = OFF');
  for (const { name } of rows) await db.query(`DELETE FROM ${name}`);
  await db.query('PRAGMA foreign_keys = ON');
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'archon-release-')));
  root = join(base, 'root');
  template = join(base, 'template');
  await mkdir(root);
  process.env.GIT_CONFIG_GLOBAL = join(root, '.gitconfig');
  // Named `source` so `asManagedClone` can link the project's storage folder to `root`.
  repo = join(root, 'source');
  await initRepo(repo);
  await writeFile(join(repo, '.gitignore'), '*.secret\n');
  await writeFile(join(repo, 'file'), 'original');
  await writeFile(join(repo, 'flagged'), 'original');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-qm', 'initial');
  const remote = join(root, 'remote.git');
  await mkdir(remote);
  await git(remote, 'init', '--bare', '-q');
  await git(repo, 'remote', 'add', 'upstream', remote);
  await git(repo, 'push', '-q', 'upstream', 'main');
  configureIsolation(worktreeConfig);
  codebaseId = randomUUID();
  created = await new WorktreeProvider(worktreeConfig).create(request());
  if (created.metadata.provenance !== 'created') throw new Error('Expected fresh creation');
  if (created.metadata.cutFromCommit === undefined) throw new Error('Expected a cut branch');
  cutFrom = created.metadata.cutFromCommit;
  creationId = created.metadata.creationId;
  await copyTree(root, template);
  await removeTempTree(root);
});

afterAll(async () => {
  if (originalGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = originalGlobalConfig;
  await removeTempTree(base);
});

beforeEach(async () => {
  setPlatformPolicies([]);
  // The remotes here are local paths, which no forge plugin serves.
  forgeAnswers({ state: 'no_forge' });
  await emptyDatabase();
  await copyTree(template, track(root));
  process.env.GIT_CONFIG_GLOBAL = join(root, '.gitconfig');
  configureIsolation(worktreeConfig);
  provider = new WorktreeProvider(worktreeConfig);
  await db.query(
    `INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ($1, 'test/repo', $2)`,
    [codebaseId, repo]
  );
  env = await isolationDb.create({
    codebase_id: codebaseId,
    workflow_type: 'task',
    workflow_id: 'release',
    working_path: created.workingPath,
    branch_name: created.branchName,
    metadata: { ...worktreeRegistrationMetadata(created.metadata) },
  });
  run = {
    id: 'run',
    workflow_name: 'test',
    conversation_id: 'conv',
    parent_conversation_id: null,
    codebase_id: codebaseId,
    status: 'cancelled',
    outcome: null,
    completed_outcome: null,
    user_message: '',
    metadata: { owned_worktree: { envId: env.id, creationId } },
    active_phase_started_at: null,
    started_at: new Date(),
    completed_at: null,
    last_activity_at: null,
    working_path: created.workingPath,
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    files_retired_at: null,
    item_id: null,
    origin: null,
  };
  store = isolationDb.createIsolationStore();
});

// A test may leave a read-only directory behind; make it removable for cleanup.
afterEach(async () => {
  if (originalGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = originalGlobalConfig;
  if (existsSync(root)) await Bun.spawn(['chmod', '-R', 'u+w', root]).exited;
});

/**
 * Recreate the run's worktree under a symlinked base. Git lists it by its
 * symlink-resolved path while Archon records the path it asked for.
 */
/**
 * The isolation records of a file-backed host, with this test's environment moved into it, so a
 * test runs once per store.
 */
async function fileStoreWithEnv(): Promise<IIsolationStore> {
  const target = (
    await (await import('../../workflows/file-host')).createFileWorkflowHost(join(root, 'store'))
  ).records.isolation;
  env = await target.create({
    codebase_id: codebaseId,
    workflow_type: 'task',
    workflow_id: 'release',
    working_path: env.working_path,
    branch_name: toBranchName(env.branch_name),
    metadata: env.metadata,
  });
  run.metadata = {
    owned_worktree: { envId: env.id, creationId: env.metadata.worktree_creation_id },
  };
  return target;
}

/** Make every `git worktree remove` fail until the returned restore runs. */
function failWorktreeRemove(): { mockRestore(): void } {
  const originalExec = gitModule.execFileAsync;
  return spyOn(gitModule, 'execFileAsync').mockImplementation(async (file, args, options) => {
    if (file === 'git' && args.includes('worktree') && args.includes('remove'))
      throw new Error('simulated remove failure');
    return originalExec(file, args, options);
  });
}

/** Hold every `git worktree remove` until `finish` resolves; `entered` resolves when one starts. */
function pauseWorktreeRemove() {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const originalExec = gitModule.execFileAsync;
  const spy = spyOn(gitModule, 'execFileAsync').mockImplementation(async (file, args, options) => {
    if (file === 'git' && args.includes('worktree') && args.includes('remove')) {
      entered.resolve();
      await finish.promise;
    }
    return originalExec(file, args, options);
  });
  return {
    entered: entered.promise,
    finish: () => finish.resolve(),
    restore: () => spy.mockRestore(),
  };
}

async function useSymlinkedBase(): Promise<void> {
  await mkdir(join(root, 'real-base'));
  await symlink(join(root, 'real-base'), join(repo, '.wt-link'));
  const config = async () => ({
    baseBranch: toBranchName('main'),
    remote: 'upstream',
    path: '.wt-link',
  });
  configureIsolation(config);
  const created = await new WorktreeProvider(config).create({ ...request(), identifier: 'linked' });
  if (created.metadata.provenance !== 'created') throw new Error('Expected fresh creation');
  // Recorded by its real path (`canonicalPath`), as Git records it.
  expect(created.workingPath).toContain('real-base');
  env = await isolationDb.create({
    codebase_id: codebaseId,
    workflow_type: 'task',
    workflow_id: 'linked',
    working_path: created.workingPath,
    branch_name: created.branchName,
    metadata: { ...worktreeRegistrationMetadata(created.metadata) },
  });
  run.working_path = created.workingPath;
  run.metadata = { owned_worktree: { envId: env.id, creationId: created.metadata.creationId } };
}

for (const persistence of ['sql', 'file'] as const) {
  test(`${persistence}: reclaim failure rolls back retirement and preserves its evidence`, async () => {
    const target = persistence === 'sql' ? store : await fileStoreWithEnv();
    await expect(
      reclaimRunWorktree(run, {
        ...target,
        withCheckoutRemoval: (observed, lease, remove) =>
          target.withCheckoutRemoval(observed, lease, () =>
            remove(async () => {
              throw new Error('retirement write failed');
            })
          ),
      })
    ).rejects.toThrow('retirement write failed');
    expect((await target.getById(env.id))?.status).toBe('active');
    expect(existsSync(env.working_path)).toBe(true);
  });
}

describe('owned worktree release', () => {
  test('a removal Git abandons halfway is finished, not left unretryable', async () => {
    const locked = join(env.working_path, 'locked');
    await mkdir(locked);
    await writeFile(join(locked, 'file'), 'cannot unlink');
    await chmod(locked, 0o555);

    const result = await reclaimRunWorktree(run, store);

    expect(result.released?.path).toBe(env.working_path);
    expect(existsSync(env.working_path)).toBe(false);
    expect(await status()).toBe('destroyed');
    expect(await git(repo, 'rev-parse', '--verify', env.branch_name)).toBeTruthy();
  });

  test.each(['sql', 'file', 'symlinked base'] as const)(
    '%s: a removal that fails while still registered keeps the checkout and can be retried',
    async persistence => {
      if (persistence === 'symlinked base') await useSymlinkedBase();
      const target = persistence === 'file' ? await fileStoreWithEnv() : store;
      const failing = failWorktreeRemove();
      try {
        await expect(reclaimRunWorktree(run, target)).rejects.toThrow('simulated remove failure');
      } finally {
        failing.mockRestore();
      }
      expect(existsSync(join(env.working_path, 'file'))).toBe(true);
      expect((await target.getById(env.id))?.status).toBe('active');
      expect(await readWorktreeLock(gitModule.toWorktreePath(env.working_path))).toBeNull();

      const result = await reclaimRunWorktree(run, target);
      expect(result.released?.path).toBe(env.working_path);
      expect(existsSync(env.working_path)).toBe(false);
      expect((await target.getById(env.id))?.status).toBe('destroyed');
    }
  );

  test('discards uncommitted work, hidden index flags, and unpushed commits; keeps the branch', async () => {
    const wt = env.working_path;
    await writeFile(join(wt, 'file'), 'unstaged');
    await writeFile(join(wt, 'staged'), 'staged');
    await git(wt, 'add', 'staged');
    await writeFile(join(wt, 'untracked'), 'untracked');
    await writeFile(join(wt, 'operator.secret'), 'ignored');
    await git(wt, 'update-index', '--assume-unchanged', 'flagged');
    await git(wt, 'update-index', '--skip-worktree', '.gitignore');
    await writeFile(join(wt, 'flagged'), 'hidden edit');
    await git(wt, 'commit', '-qm', 'unpushed', '--', 'staged');
    const head = await git(wt, 'rev-parse', 'HEAD');

    const result = await reclaimRunWorktree(run, store);

    expect(result).toEqual({
      released: { path: wt, branch: env.branch_name, branchDeleted: false },
      warnings: [],
    });
    expect(existsSync(wt)).toBe(false);
    expect(await status()).toBe('destroyed');
    expect(await git(repo, 'rev-parse', '--verify', env.branch_name)).toBe(head);
    await expect(reclaimRunWorktree(run, store)).resolves.toEqual({ warnings: [] });
  });

  test('a generated branch still at its start point goes with the worktree', async () => {
    recordStartPoint();
    const result = await reclaimRunWorktree(run, store);
    expect(result.released?.branchDeleted).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(existsSync(env.working_path)).toBe(false);
    expect(await branchExists(env.branch_name)).toBe(false);
  });

  test('a generated branch with an unpushed commit is kept', async () => {
    recordStartPoint();
    await writeFile(join(env.working_path, 'work'), 'work');
    await git(env.working_path, 'add', 'work');
    await git(env.working_path, 'commit', '-qm', 'work');
    const result = await reclaimRunWorktree(run, store);
    expect(result.released?.branchDeleted).toBe(false);
    expect(await branchExists(env.branch_name)).toBe(true);
  });

  test('a generated branch checked out in another checkout is kept', async () => {
    recordStartPoint();
    await git(repo, 'checkout', '-q', '--ignore-other-worktrees', env.branch_name);
    const result = await reclaimRunWorktree(run, store);
    expect(result.released?.branchDeleted).toBe(false);
    expect(existsSync(env.working_path)).toBe(false);
    expect(await branchExists(env.branch_name)).toBe(true);
  });

  test('a branch the launch named is kept even at its start point', async () => {
    const named = await provider.create({
      ...request(),
      identifier: 'build/8-y',
      taskBranch: { kind: 'new', branch: toBranchName('build/8-y') },
    });
    if (named.metadata.provenance !== 'created') throw new Error('Expected fresh creation');
    const namedEnv = await isolationDb.create({
      codebase_id: codebaseId,
      workflow_type: 'task',
      workflow_id: 'build/8-y',
      working_path: named.workingPath,
      branch_name: named.branchName,
      metadata: { ...worktreeRegistrationMetadata(named.metadata) },
    });
    recordStartPoint();
    const result = await reclaimRunWorktree(
      {
        ...run,
        working_path: named.workingPath,
        metadata: { owned_worktree: { envId: namedEnv.id, creationId: named.metadata.creationId } },
      },
      store
    );
    expect(result.released?.branchDeleted).toBe(false);
    expect(existsSync(named.workingPath)).toBe(false);
    expect(await branchExists('build/8-y')).toBe(true);
  });

  test('removes a worktree with an initialized submodule', async () => {
    const lib = join(root, 'lib');
    await initRepo(lib);
    await writeFile(join(lib, 'lib'), 'lib');
    await git(lib, 'add', '.');
    await git(lib, 'commit', '-qm', 'lib');
    await git(
      env.working_path,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      lib,
      'lib'
    );
    await git(env.working_path, 'commit', '-qm', 'add submodule');
    expect(existsSync(join(env.working_path, 'lib', 'lib'))).toBe(true);

    await reclaimRunWorktree(run, store);

    expect(existsSync(env.working_path)).toBe(false);
    expect(await status()).toBe('destroyed');
  });

  test('a claimable run on the checkout refuses release and leaves it usable', async () => {
    recordStartPoint();
    const other = await seedRunAt(env.working_path, 'paused');
    await expect(reclaimRunWorktree(run, store)).rejects.toThrow(
      `run ${other.slice(0, 8)} is paused; checkout kept`
    );
    expect(existsSync(env.working_path)).toBe(true);
    expect(await branchExists(env.branch_name)).toBe(true);
    expect(await status()).toBe('active');
    expect(await readWorktreeLock(gitModule.toWorktreePath(env.working_path))).toBeNull();
  });

  test('a detached adoption row without a path cannot claim the checkout once release begins', async () => {
    const adopter = await seedRunAt(null, 'pending');
    const removal = pauseWorktreeRemove();
    const release = reclaimRunWorktree(run, store);
    try {
      await removal.entered;
      const claim = claimPendingWorkflowRun(adopter, env.working_path).catch(
        (error: unknown) => error
      );
      removal.finish();
      await release;
      expect(await claim).toMatchObject({ reason: 'checkout_released' });
    } finally {
      removal.finish();
      await release.catch(() => {});
      removal.restore();
    }
    expect(existsSync(env.working_path)).toBe(false);
  });

  test('a run that reuses the checkout during removal can neither start nor adopt it', async () => {
    const removal = pauseWorktreeRemove();
    const release = reclaimRunWorktree(run, store);
    try {
      await removal.entered;
      const lateRun = seedRunAt(env.working_path, 'pending');
      expect(await provider.create(request()).catch((err: unknown) => err)).toBeInstanceOf(Error);
      removal.finish();
      await release;
      await expect(claimPendingWorkflowRun(await lateRun)).rejects.toMatchObject({
        reason: 'checkout_released',
      });
    } finally {
      removal.finish();
      await release.catch(() => {});
      removal.restore();
    }
    expect(existsSync(env.working_path)).toBe(false);

    // Once a fresh checkout is registered at the path again, runs there start normally.
    const fresh = await provider.create(request());
    await isolationDb.create({
      codebase_id: codebaseId,
      workflow_type: 'task',
      workflow_id: 'release',
      working_path: fresh.workingPath,
      branch_name: fresh.branchName,
    });
    expect(
      await claimPendingWorkflowRun(await seedRunAt(fresh.workingPath, 'pending'))
    ).not.toBeNull();
  });

  test("an operator's lock refuses release", async () => {
    await git(repo, 'worktree', 'lock', '--reason', 'operator', env.working_path);
    await expect(reclaimRunWorktree(run, store)).rejects.toThrow('Could not release worktree');
    expect(existsSync(env.working_path)).toBe(true);
    expect(await status()).toBe('active');
    expect(await readWorktreeLock(gitModule.toWorktreePath(env.working_path))).toEqual({
      reason: 'operator',
    });
  });

  test('mismatched marker refuses replacement estate', async () => {
    const { gitDir } = await getGitCheckoutIdentity(env.working_path);
    await writeFile(join(gitDir, 'archon-creation-id'), 'replacement');
    await expect(reclaimRunWorktree(run, store)).rejects.toThrow('identity changed');
    expect(existsSync(env.working_path)).toBe(true);
    expect(await status()).toBe('active');
  });

  test.each([false, true])(
    'a vanished but registered detached checkout is retained (symlinked base: %s)',
    async symlinked => {
      if (symlinked) await useSymlinkedBase();
      await git(env.working_path, 'checkout', '--detach', '-q');
      await rm(env.working_path, { recursive: true });
      await expect(reclaimRunWorktree(run, store)).rejects.toThrow('still registered');
      expect(await status()).toBe('active');
    }
  );

  test('a residual directory survives removal and keeps the row active', async () => {
    const originalExec = gitModule.execFileAsync;
    const exec = spyOn(gitModule, 'execFileAsync').mockImplementation(
      async (file, args, options) => {
        const result = await originalExec(file, args, options);
        if (file === 'git' && args.includes('worktree') && args.includes('remove')) {
          await mkdir(env.working_path);
          await writeFile(join(env.working_path, 'late.secret'), 'late residue');
        }
        return result;
      }
    );
    try {
      const reclaim = reclaimRunWorktree(run, store);
      await expect(reclaim).rejects.toThrow('filesystem removal incomplete');
      await expect(reclaim).rejects.toThrow(`Retained directory at ${env.working_path}`);
      expect(await readFile(join(env.working_path, 'late.secret'), 'utf8')).toBe('late residue');
      expect(await status()).toBe('active');
    } finally {
      exec.mockRestore();
    }
  });
});

describe('completed run worktree release', () => {
  const readers = () => ({
    getCodebase: codebaseDb.getCodebase,
    isConversationCheckout: envUsersDb.isConversationCheckout,
  });
  const assess = () =>
    assessCompletedRunWorktree({ ...run, status: 'completed' }, store, readers());
  const commitInWorktree = async (): Promise<void> => {
    await writeFile(join(env.working_path, 'work'), 'work');
    await git(env.working_path, 'add', 'work');
    await git(env.working_path, 'commit', '-qm', 'work');
  };

  beforeEach(async () => {
    await git(join(root, 'remote.git'), 'symbolic-ref', 'HEAD', 'refs/heads/main');
    await mkdir(join(repo, '.archon'));
    await writeFile(join(repo, '.archon', 'config.yaml'), 'worktree:\n  remote: upstream\n');
  });

  test.each(
    (['sql', 'file'] as const).flatMap(persistence =>
      ([true, false] as const).map(recorded => ({ persistence, recorded }))
    )
  )(
    '$persistence: a clean checkout with no commits of its own is removed; start point recorded: $recorded',
    async ({ persistence, recorded }) => {
      if (recorded) recordStartPoint();
      const target = persistence === 'sql' ? store : await fileStoreWithEnv();
      const completed = { ...run, status: 'completed' as const };

      expect(await assessCompletedRunWorktree(completed, target, readers())).toEqual({
        disposition: 'release',
      });
      await releaseCompletedRunWorktree(completed, target, readers());

      expect(existsSync(env.working_path)).toBe(false);
      expect((await target.getById(env.id))?.status).toBe('destroyed');
      // Without a recorded start point the branch is kept: nothing proves it holds no work.
      expect(await branchExists(env.branch_name)).toBe(!recorded);
    }
  );

  test("a clean checkout a conversation works in is the conversation's, not the run's to remove", async () => {
    await bindConversation(env.id, env.working_path);
    expect(await assess()).toBeNull();
  });

  test('in a repository with no remote, a commit keeps the checkout with no git error', async () => {
    await rm(join(repo, '.archon'), { recursive: true });
    await git(repo, 'remote', 'remove', 'upstream');
    await commitInWorktree();
    // With no remote, the base commit is on no remote either.
    expect(await assess()).toEqual({
      disposition: 'retained',
      reason: 'unpushed_commits',
      detail: '2 commit(s) on no remote',
    });
    expect(existsSync(env.working_path)).toBe(true);
    expect(await status()).toBe('active');
  });

  test('a commit made after a push that left tracking refs stale keeps the checkout', async () => {
    await commitInWorktree();
    await pushByUrl();
    await writeFile(join(env.working_path, 'later'), 'later');
    await git(env.working_path, 'add', 'later');
    await git(env.working_path, 'commit', '-qm', 'later');
    expect(await assess()).toEqual({
      disposition: 'retained',
      reason: 'unpushed_commits',
      detail: '1 commit(s) on no remote',
    });
  });

  test('uncommitted changes keep the checkout', async () => {
    await writeFile(join(env.working_path, 'file'), 'edited');
    expect(await assess()).toEqual({
      disposition: 'retained',
      reason: 'uncommitted_changes',
      detail: 'has uncommitted changes',
    });
  });

  // A push by URL leaves no remote-tracking ref, so only the live remote proves it.
  const pushByUrl = async (): Promise<void> => {
    await git(
      env.working_path,
      'push',
      '-q',
      join(root, 'remote.git'),
      `HEAD:refs/heads/${env.branch_name}`
    );
    // Git on Windows matches the path to the upstream URL and writes the tracking ref anyway.
    await git(repo, 'update-ref', '-d', `refs/remotes/upstream/${env.branch_name}`);
  };

  test('a pushed run-named checkout is removed, keeping its local and remote branch', async () => {
    recordStartPoint();
    await commitInWorktree();
    await pushByUrl();
    expect(await git(repo, 'branch', '--remotes')).not.toContain(env.branch_name);
    const completed = { ...run, status: 'completed' as const };
    expect(await assessCompletedRunWorktree(completed, store, readers())).toEqual({
      disposition: 'release',
    });

    let inClaim = false;
    const registrationStore: IIsolationStore = {
      ...store,
      withCheckoutRemoval: async (observed, lease, remove) => {
        inClaim = true;
        try {
          return await store.withCheckoutRemoval(observed, lease, remove);
        } finally {
          inClaim = false;
        }
      },
    };
    const networkClaims: boolean[] = [];
    const originalExec = gitModule.execFileAsync;
    const exec = spyOn(gitModule, 'execFileAsync').mockImplementation(
      async (file, args, options) => {
        if (args.includes('ls-remote')) networkClaims.push(inClaim);
        return originalExec(file, args, options);
      }
    );
    try {
      await releaseCompletedRunWorktree(completed, registrationStore, readers());
      expect(networkClaims).toEqual([false]);
    } finally {
      exec.mockRestore();
    }

    expect(existsSync(env.working_path)).toBe(false);
    expect(await status()).toBe('destroyed');
    expect(await git(repo, 'branch', '--list', env.branch_name)).toContain(env.branch_name);
    expect(await git(repo, 'ls-remote', 'upstream', `refs/heads/${env.branch_name}`)).not.toBe('');
  });

  test('a remote that cannot be read keeps a checkout with commits tracking refs miss', async () => {
    await commitInWorktree();
    await git(repo, 'remote', 'set-url', 'upstream', join(root, 'missing.git'));
    expect(await assess()).toMatchObject({ disposition: 'retained', reason: 'check_failed' });
    await expect(
      releaseCompletedRunWorktree({ ...run, status: 'completed' }, store, readers())
    ).rejects.toThrow();
    expect(existsSync(env.working_path)).toBe(true);
    expect(await status()).toBe('active');
  });

  test('a worktree created for a named branch is never released at run end', async () => {
    const named = await provider.create({
      ...request(),
      identifier: 'build/7-x',
      taskBranch: { kind: 'new', branch: toBranchName('build/7-x') },
    });
    if (named.metadata.provenance !== 'created') throw new Error('Expected fresh creation');
    const namedEnv = await isolationDb.create({
      codebase_id: codebaseId,
      workflow_type: 'task',
      workflow_id: 'build/7-x',
      working_path: named.workingPath,
      branch_name: named.branchName,
      metadata: { ...worktreeRegistrationMetadata(named.metadata) },
    });
    // Clean and fully pushed, so only the named branch can keep it.
    await git(named.workingPath, 'push', '-q', 'upstream', 'HEAD:refs/heads/build/7-x');
    await git(repo, 'fetch', '-q', 'upstream');

    expect(
      await assessCompletedRunWorktree(
        {
          ...run,
          status: 'completed',
          working_path: named.workingPath,
          metadata: {
            owned_worktree: { envId: namedEnv.id, creationId: named.metadata.creationId },
          },
        },
        store,
        readers()
      )
    ).toBeNull();
    expect(existsSync(named.workingPath)).toBe(true);
  });

  test('release keeps a checkout a run started on after the assessment', async () => {
    const completed = { ...run, status: 'completed' as const };
    expect(await assessCompletedRunWorktree(completed, store, readers())).toEqual({
      disposition: 'release',
    });
    const racing = holderAtClaim(() => seedRunAt(env.working_path, 'running'));
    try {
      await expect(releaseCompletedRunWorktree(completed, store, readers())).rejects.toThrow(
        'is running; checkout kept'
      );
    } finally {
      racing.mockRestore();
    }
    expect(existsSync(env.working_path)).toBe(true);
    expect(await status()).toBe('active');
  });

  test("release keeps a checkout the completed run's own open asks will hand over", async () => {
    run.id = await seedRunAt(env.working_path, 'completed');
    await db.query('UPDATE remote_agent_workflow_runs SET metadata = $1 WHERE id = $2', [
      JSON.stringify(run.metadata),
      run.id,
    ]);
    await seedOpenAsks(run.id);
    await expect(
      releaseCompletedRunWorktree({ ...run, status: 'completed' }, store, readers())
    ).rejects.toThrow('left open asks that will hand over this checkout');
    expect(existsSync(env.working_path)).toBe(true);
    expect(await status()).toBe('active');
  });

  test('the completing run does not hold its own checkout', async () => {
    run.id = await seedRunAt(env.working_path, 'running');
    expect(await assess()).toEqual({ disposition: 'release' });
  });

  test.each(['running', 'paused'])('another %s run keeps the checkout', async otherStatus => {
    const other = await seedRunAt(env.working_path, otherStatus);
    const assessed = await assess();
    expect(assessed).toMatchObject({ disposition: 'retained', reason: 'in_use' });
    // The holder is the other run, whatever the wording around it.
    expect(assessed && 'detail' in assessed ? assessed.detail : '').toContain(other.slice(0, 8));
  });

  test('a check that cannot run is reported, not thrown', async () => {
    run.metadata = { owned_worktree: { envId: env.id, creationId: randomUUID() } };
    expect(await assess()).toEqual({
      disposition: 'retained',
      reason: 'check_failed',
      detail: 'creation proof does not match its isolation record',
    });
  });

  test.each(['uncommitted_changes', 'unpushed_commits'] as const)(
    'work arriving before the registration claim is checked under the worktree lock (%s)',
    async reason => {
      const real = store;
      const racing: IIsolationStore = {
        ...real,
        withCheckoutRemoval: async (observed, lease, remove) => {
          await writeFile(join(env.working_path, 'late'), 'late work');
          if (reason === 'unpushed_commits') {
            await git(env.working_path, 'add', 'late');
            await git(env.working_path, 'commit', '-qm', 'late work');
          }
          return real.withCheckoutRemoval(observed, lease, remove);
        },
      };
      await expect(
        releaseCompletedRunWorktree({ ...run, status: 'completed' }, racing, readers())
      ).rejects.toThrow(`no longer releasable: ${reason}`);
      expect(await readFile(join(env.working_path, 'late'), 'utf8')).toBe('late work');
      expect(await status()).toBe('active');
      expect(await readWorktreeLock(gitModule.toWorktreePath(env.working_path))).toBeNull();
    }
  );
});

test('every sweep keeps a worktree in a repository with no merge remote, reporting why', async () => {
  await writeFile(join(env.working_path, 'work'), 'work');
  await git(env.working_path, 'add', 'work');
  await git(env.working_path, 'commit', '-qm', 'work');
  await db.query(
    `UPDATE remote_agent_isolation_environments SET created_at = datetime('now', '-30 days') WHERE id = $1`,
    [env.id]
  );
  // Pushed to a remote nobody named for merges, so no unpushed commit keeps it from --days.
  await git(env.working_path, 'push', '-q', 'upstream', `HEAD:refs/heads/${env.branch_name}`);
  expect(await cleanByDays(14)).toEqual([NO_MERGE_REMOTE_REASON]);

  await git(repo, 'remote', 'remove', 'upstream');
  const manual = await sweepMerged(codebaseId, repo);
  expect(manual).toMatchObject({
    errors: [],
    removed: [],
    skipped: [{ branchName: env.branch_name, reason: NO_MERGE_REMOTE_REASON }],
  });
  const scheduled = await runScheduledCleanup();
  expect(scheduled.errors).toEqual([]);
  expect(scheduled.skipped).toEqual([{ id: env.id, reason: NO_MERGE_REMOTE_REASON }]);
  expect(await status()).toBe('active');
  expect(existsSync(env.working_path)).toBe(true);
});

describe('the scheduled sweep keeps work that exists nowhere else', () => {
  test('a missing checkout keeps the branch it created while it holds a commit on no remote', async () => {
    await writeFile(join(env.working_path, 'work'), 'work');
    await git(env.working_path, 'add', 'work');
    await git(env.working_path, 'commit', '-qm', 'work');
    const tip = await git(env.working_path, 'rev-parse', 'HEAD');
    await git(repo, 'worktree', 'remove', env.working_path);

    const report = await runScheduledCleanup();

    expect(report.skipped).toContainEqual({
      id: env.id,
      reason: `path missing but 1 unpushed commit(s); remove it explicitly with archon isolation complete --branch ${env.branch_name} --force`,
    });
    expect(await status()).toBe('active');
    expect(await git(repo, 'rev-parse', env.branch_name)).toBe(tip);
  });
});

test.each(['a clone', 'a directory without a Git entry'] as const)(
  'listing and forced cleanup keep a replacement at the path: %s',
  async replacement => {
    await git(repo, 'worktree', 'remove', env.working_path);
    if (replacement === 'a clone') await git(root, 'clone', '-q', repo, env.working_path);
    else await mkdir(env.working_path);
    await writeFile(join(env.working_path, 'operator-file'), 'keep me');
    const { listEnvironments } = await import('../../operations/isolation-operations');
    const listed = (await listEnvironments()).flatMap(codebase => codebase.environments);
    expect(listed.map(row => row.id)).toContain(env.id);

    await expect(
      removeEnvironment(env, { discardUncommittedWork: true, overrideHolders: true })
    ).rejects.toThrow('ownership');
    expect(await readFile(join(env.working_path, 'operator-file'), 'utf8')).toBe('keep me');
    expect(await status()).toBe('active');
    expect(await git(repo, 'branch', '--list', env.branch_name)).toContain(env.branch_name);
  }
);

// Windows has no mode that keeps a directory's files, and root ignores the mode.
test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'ordinary cleanup finishes a removal Git stopped at an ignored read-only directory',
  async () => {
    const readOnly = join(env.working_path, 'readonly');
    await writeFile(join(repo, '.git', 'info', 'exclude'), 'readonly/\n');
    await mkdir(readOnly);
    await writeFile(join(readOnly, 'file'), 'build output');
    await chmod(readOnly, 0o555);

    const result = await removeEnvironment(env);

    expect(result.outcome).toEqual({ kind: 'removed' });
    expect(result.warnings).toEqual([]);
    expect(existsSync(env.working_path)).toBe(false);
    expect(await status()).toBe('destroyed');
    expect(await branchExists(env.branch_name)).toBe(false);
  }
);

test.each(['without its .git file', 'with a .git file that leads nowhere'] as const)(
  'every sweep says how to clear the rest of an unfinished removal: %s',
  async rest => {
    setPlatformPolicies([{ id: 'cli', workspaceRetention: 'age-based' }]);
    const dotGit = await readFile(join(env.working_path, '.git'), 'utf8');
    await git(repo, 'worktree', 'remove', env.working_path);
    await mkdir(env.working_path);
    await writeFile(join(env.working_path, 'rest'), 'build output');
    if (rest === 'with a .git file that leads nowhere')
      await writeFile(join(env.working_path, '.git'), dotGit);
    await git(repo, 'remote', 'rename', 'upstream', 'origin');
    await db.query(
      `UPDATE remote_agent_isolation_environments SET created_by_platform = 'cli', created_at = datetime('now', '-30 days') WHERE id = $1`,
      [env.id]
    );
    const failures = [
      ...(await sweepMerged(codebaseId, repo)).errors.map(failure => failure.error),
      ...(await sweepStaleCleanup(1)).projects.flatMap(project =>
        project.worktrees.map(tree => (tree.outcome === 'failed' ? tree.reason : tree.outcome))
      ),
      ...(await runScheduledCleanup()).errors.map(failure => failure.error),
    ];
    expect(failures).toHaveLength(3);
    for (const failure of failures)
      expect(failure).toContain(`Archon keeps the directory at ${env.working_path}`);
    expect(await readFile(join(env.working_path, 'rest'), 'utf8')).toBe('build output');
    expect(await status()).toBe('active');

    await rm(env.working_path, { recursive: true });
    expect((await sweepMerged(codebaseId, repo)).errors).toEqual([]);
    expect(await status()).toBe('destroyed');
  }
);

test('ordinary cleanup removes a proven checkout and its branch', async () => {
  const result = await removeEnvironment(env);
  expect(result.worktreeRemoved).toBe(true);
  expect(result.branchDeleted).toBe(true);
  expect(existsSync(env.working_path)).toBe(false);
  expect(await status()).toBe('destroyed');
  expect(await git(repo, 'branch', '--list', env.branch_name)).toBe('');
});

test.each(['worktreeRemoved', 'directoryClean'] as const)(
  'incomplete %s preserves the active registration and published remote ref',
  async field => {
    await git(repo, 'remote', 'rename', 'upstream', 'origin');
    await git(repo, 'push', '-q', 'origin', env.branch_name);
    const ref = `refs/heads/${env.branch_name}`;
    const published = await git(repo, 'ls-remote', 'origin', ref);
    expect(published).toContain(ref);
    const partial = spyOn(getIsolationProvider(), 'destroy').mockResolvedValue({
      worktreeRemoved: true,
      directoryClean: true,
      branchDeleted: null,
      warnings: ['Retained directory'],
      [field]: false,
    });
    try {
      const result = await removeEnvironment(env, { deleteLocalBranch: true });
      expect(result.outcome.kind).toBe('incomplete');
      expect(await status()).toBe('active');
      expect(await git(repo, 'ls-remote', 'origin', ref)).toBe(published);
    } finally {
      partial.mockRestore();
    }
  }
);

async function advanceUnpublishedTip(mode: string, prHead: string): Promise<void> {
  if (mode !== 'head-ahead' && mode !== 'branch-ahead') return;
  if (mode === 'head-ahead') await git(env.working_path, 'checkout', '--detach', prHead);
  await writeFile(join(env.working_path, 'unpublished'), 'keep me');
  await git(env.working_path, 'add', 'unpublished');
  await git(env.working_path, 'commit', '-qm', 'unpublished');
  if (mode === 'branch-ahead') await git(env.working_path, 'checkout', '--detach', prHead);
}

test.each(['both', 'head-only', 'branch-only'] as const)(
  'cleanup retains unpublished merge resolution at local tip: %s',
  async mode => {
    await git(repo, 'remote', 'rename', 'upstream', 'origin');
    await git(join(root, 'remote.git'), 'symbolic-ref', 'HEAD', 'refs/heads/main');
    await writeFile(join(env.working_path, 'left'), 'left');
    await git(env.working_path, 'add', 'left');
    await git(env.working_path, 'commit', '-qm', 'left');
    const left = await git(env.working_path, 'rev-parse', 'HEAD');
    await writeFile(join(repo, 'right'), 'right');
    await git(repo, 'add', 'right');
    await git(repo, 'commit', '-qm', 'right');
    await git(env.working_path, 'merge', '--no-ff', 'main', '-m', 'local merge');
    await writeFile(join(env.working_path, 'resolution'), 'unpublished resolution');
    await git(env.working_path, 'add', 'resolution');
    await git(env.working_path, 'commit', '--amend', '--no-edit');
    await git(repo, 'merge', '--no-ff', left, '-m', 'published merge');
    await git(repo, 'push', '-q', 'origin', 'main');
    expect(await git(repo, 'cherry', 'origin/main', env.branch_name)).toBe('');
    if (mode === 'head-only') {
      await git(env.working_path, 'checkout', '--detach', 'HEAD');
      await git(repo, 'branch', '-f', env.branch_name, 'main');
    }
    if (mode === 'branch-only') await git(env.working_path, 'checkout', '--detach', 'main');
    const branchTip = await git(repo, 'rev-parse', env.branch_name);
    const headTip = await git(env.working_path, 'rev-parse', 'HEAD');
    const result = await sweepMerged(codebaseId, repo);
    expect(result.errors).toEqual([]);
    expect(result.removed).toEqual([]);
    // The run's own worktree: the commit no remote holds is what keeps it.
    expect(result.skipped).toContainEqual({
      branchName: env.branch_name,
      reason: expect.stringContaining('1 unpushed commit(s)'),
    });
    expect(await status()).toBe('active');
    expect(await git(repo, 'rev-parse', env.branch_name)).toBe(branchTip);
    expect(await git(env.working_path, 'rev-parse', 'HEAD')).toBe(headTip);
  }
);

// Ancestry and patch evidence share one Git judgment of both tips, and dirty and paused
// checkouts are refused whatever the evidence, so only ancestry runs every mode. A closed
// PR's tips are judged like a commit-associated PR's, which the squash table below covers.
test.each([
  ...(['covered', 'head-ahead', 'branch-ahead', 'dirty', 'paused'] as const).map(mode => ({
    signal: 'ancestry' as const,
    mode,
  })),
  { signal: 'patch' as const, mode: 'covered' as const },
  { signal: 'closed' as const, mode: 'covered' as const },
])(
  'legacy $signal cleanup evidence with $mode work: every tip stays protected',
  async ({ signal, mode }) => {
    await git(repo, 'remote', 'rename', 'upstream', 'origin');
    await git(join(root, 'remote.git'), 'symbolic-ref', 'HEAD', 'refs/heads/main');
    await writeFile(join(env.working_path, 'feature'), 'published work');
    await git(env.working_path, 'add', 'feature');
    await git(env.working_path, 'commit', '-qm', 'feature');
    const prHead = await git(env.working_path, 'rev-parse', 'HEAD');
    await git(env.working_path, 'push', '-q', 'origin', 'HEAD:refs/heads/published-feature');
    if (signal === 'ancestry') await git(repo, 'merge', '--ff-only', env.branch_name);
    if (signal === 'patch') {
      await writeFile(join(repo, 'main-only'), 'base work');
      await git(repo, 'add', 'main-only');
      await git(repo, 'commit', '-qm', 'advance base');
      await git(repo, 'cherry-pick', prHead);
      expect(await git(repo, 'rev-parse', 'HEAD')).not.toBe(prHead);
    }
    await git(repo, 'push', '-q', 'origin', 'main');
    await advanceUnpublishedTip(mode, prHead);
    if (mode === 'dirty') await writeFile(join(env.working_path, 'feature'), 'operator edits');
    if (mode === 'paused') await seedRunAt(env.working_path, 'paused');
    const failedRun = mode === 'covered' ? await seedRunAt(env.working_path, 'failed') : null;
    if (signal === 'closed')
      forgeAnswers({
        state: 'none_open',
        ended: [{ state: 'closed', headSha: prHead }],
        commits: { kind: 'answered', unknown: false },
      });
    if (signal === 'closed') {
      const withoutOptIn = await sweepMerged(codebaseId, repo);
      expect(withoutOptIn.removed).toEqual([]);
      expect(await status()).toBe('active');
    }
    const result = await sweepMerged(codebaseId, repo, {
      includeClosed: signal === 'closed',
    });
    const reclaimed = mode === 'covered';
    expect(result.errors).toEqual([]);
    expect(result.removed).toEqual(reclaimed ? [env.branch_name] : []);
    expect(existsSync(env.working_path)).toBe(!reclaimed);
    expect(await status()).toBe(reclaimed ? 'destroyed' : 'active');
    expect(await git(repo, 'branch', '--list', env.branch_name)).toEqual(
      reclaimed ? '' : expect.stringContaining(env.branch_name)
    );
    if (failedRun)
      expect(result.releasedFailedRuns).toEqual([
        {
          branchName: env.branch_name,
          runId: failedRun,
          reason: signal === 'closed' ? 'PR closed' : 'merged',
        },
      ]);
  }
);

// Dirty and paused checkouts are refused after the verdict; the legacy table covers them.
test.each([
  'covered',
  'head-base',
  'branch-base',
  'head-ahead',
  'branch-ahead',
  'older-plugin',
] as const)('squash merge from a branch of another name, deleted on the remote: %s', async mode => {
  await git(repo, 'remote', 'rename', 'upstream', 'origin');
  await git(join(root, 'remote.git'), 'symbolic-ref', 'HEAD', 'refs/heads/main');
  for (const value of ['first', 'second', 'third']) {
    await writeFile(join(env.working_path, 'feature'), value);
    await git(env.working_path, 'add', 'feature');
    await git(env.working_path, 'commit', '-qm', value);
  }
  const prHead = await git(env.working_path, 'rev-parse', 'HEAD');
  await git(env.working_path, 'push', '-q', 'origin', 'HEAD:refs/heads/published-feature');
  await git(repo, 'merge', '--squash', env.branch_name);
  await git(repo, 'commit', '-qm', 'squashed feature');
  await git(repo, 'push', '-q', 'origin', 'main', ':refs/heads/published-feature');
  await git(env.working_path, 'reset', '--hard', 'HEAD~1');
  if (mode === 'head-ahead' || mode === 'branch-ahead') {
    await git(env.working_path, 'reset', '--hard', prHead);
    if (mode === 'head-ahead') await git(env.working_path, 'checkout', '--detach', prHead);
    await git(env.working_path, 'commit', '--allow-empty', '-qm', 'unpublished work');
    if (mode === 'branch-ahead') await git(env.working_path, 'checkout', '--detach', prHead);
  }
  if (mode === 'head-base') await git(env.working_path, 'checkout', '--detach', `${prHead}~3`);
  if (mode === 'branch-base') {
    await git(env.working_path, 'checkout', '--detach', 'HEAD');
    await git(repo, 'branch', '-f', env.branch_name, `${prHead}~3`);
  }
  const reclaimed = ['covered', 'head-base', 'branch-base'].includes(mode);
  expect(
    await gitModule.isBranchMerged(
      toRepoPath(repo),
      toBranchName(env.branch_name),
      toBranchName('origin/main')
    )
  ).toBe(mode === 'branch-base');
  expect(
    await gitModule.isPatchEquivalent(
      toRepoPath(repo),
      toBranchName(env.branch_name),
      toBranchName('origin/main')
    )
  ).toBe(mode === 'branch-base');

  const update = 'archon plugin update coleam00/Archon/plugins/forge-github';
  forgeAnswers(
    mode === 'older-plugin'
      ? { state: 'none_open', ended: [], commits: { kind: 'unsupported', reason: update } }
      : {
          state: 'none_open',
          ended: [{ state: 'merged', headSha: prHead }],
          commits: { kind: 'answered', unknown: false },
        }
  );
  const result = await sweepMerged(codebaseId, repo);
  expect(result.errors).toEqual([]);
  expect(result.removed).toEqual(reclaimed ? [env.branch_name] : []);
  expect(existsSync(env.working_path)).toBe(!reclaimed);
  expect(await status()).toBe(reclaimed ? 'destroyed' : 'active');
  expect(result.skipped).toHaveLength(reclaimed ? 0 : 1);
  if (mode === 'older-plugin') expect(result.skipped[0].reason).toContain(update);
});

// How the forge's answers are read belongs to the adapters' reader test. Here a remote that
// cannot be read, a failed read and an unknown commit show that both sweeps retain the
// checkout and report why.
test.each(['remote', 'failed-read', 'unknown-commit'] as const)(
  'cleanup retains and reports PR inspection: %s',
  async failure => {
    await git(repo, 'remote', 'rename', 'upstream', 'origin');
    await git(join(root, 'remote.git'), 'symbolic-ref', 'HEAD', 'refs/heads/main');
    await writeFile(join(env.working_path, 'feature'), 'unmerged work');
    await git(env.working_path, 'add', 'feature');
    await git(env.working_path, 'commit', '-qm', 'feature');
    const tip = await git(env.working_path, 'rev-parse', 'HEAD');
    await db.query(
      "UPDATE remote_agent_isolation_environments SET created_at = '2020-01-01' WHERE id = $1",
      [env.id]
    );
    forgeAnswers(
      failure === 'unknown-commit'
        ? { state: 'none_open', ended: [], commits: { kind: 'answered', unknown: true } }
        : { failure: { kind: 'rate_limited', message: 'the forge limits requests' } }
    );
    const originalExec = gitModule.execFileAsync;
    const exec = spyOn(gitModule, 'execFileAsync').mockImplementation(
      async (file, args, options) => {
        if (failure === 'remote' && args.includes('get-url'))
          throw new Error('remote inspection failed');
        return originalExec(file, args, options);
      }
    );
    const reason = {
      remote:
        'PR state lookup failed (Git could not read the URL of remote origin) — merge state unverifiable',
      'failed-read':
        'PR state lookup failed (the forge limits requests) — merge state unverifiable',
      'unknown-commit':
        'no pull request covers all local work — a local commit was not found in the configured repository',
    }[failure];
    try {
      const manual = await sweepMerged(codebaseId, repo);
      expect(manual.errors).toEqual([]);
      expect(manual.removed).toEqual([]);
      expect(manual.skipped).toEqual([{ branchName: env.branch_name, reason }]);
      const scheduled = await runScheduledCleanup();
      expect(scheduled.errors).toEqual([]);
      expect(scheduled.removed).toEqual([]);
      expect(scheduled.skipped).toContainEqual({
        id: env.id,
        reason,
      });
      expect(existsSync(env.working_path)).toBe(true);
      expect(await status()).toBe('active');
      expect(await git(repo, 'rev-parse', env.branch_name)).toBe(tip);
    } finally {
      exec.mockRestore();
    }
  }
);

/**
 * Each way a worktree is cleaned up on its own terms, on a remote that a forge serves: how
 * the worktree gets there, and the cleanup, which returns what kept the worktree.
 */
const NONE_OPEN = {
  state: 'none_open' as const,
  ended: [],
  commits: { kind: 'answered' as const, unknown: false },
};
/** `isolation cleanup --days <days>` on the fixture's worktree: why it was not removed, if so. */
async function cleanByDays(days: number): Promise<string[]> {
  setPlatformPolicies([{ id: 'cli', workspaceRetention: 'age-based' }]);
  await db.query(
    `UPDATE remote_agent_isolation_environments SET created_by_platform = 'cli' WHERE id = $1`,
    [env.id]
  );
  const { projects } = await sweepStaleCleanup(days);
  return projects.flatMap(({ worktrees }) =>
    worktrees.flatMap(tree => (tree.outcome === 'cleaned' ? [] : [tree.reason]))
  );
}
/** Commit a new `file` in the fixture's worktree, dated `days` ago. */
async function commitDaysAgo(file: string, days: number): Promise<void> {
  await writeFile(join(env.working_path, file), file);
  await git(env.working_path, 'add', file);
  const date = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  process.env.GIT_COMMITTER_DATE = date;
  try {
    await git(env.working_path, 'commit', '-qm', file, '--date', date);
  } finally {
    delete process.env.GIT_COMMITTER_DATE;
  }
}
const FORGE_ROWS = [
  {
    row: 'a named branch, pushed and idle for six weeks, by the schedule',
    named: true,
    merged: false,
    clean: async () => (await runScheduledCleanup()).skipped.map(({ reason }) => reason),
  },
  {
    row: 'a named branch, pushed and idle for six weeks, by --days',
    named: true,
    merged: false,
    clean: () => cleanByDays(14),
  },
  {
    row: 'a named branch already on the base branch, by the merged cleanup',
    named: true,
    merged: true,
    clean: async () => (await sweepMerged(codebaseId, repo)).skipped.map(({ reason }) => reason),
  },
  {
    row: "a run's own pushed branch, by the merged cleanup",
    named: false,
    merged: false,
    clean: async () => (await sweepMerged(codebaseId, repo)).skipped.map(({ reason }) => reason),
  },
  {
    row: 'a named branch already on the base branch, by completing it',
    named: true,
    merged: true,
    clean: async () => {
      const outcome = await completeBranch({ branch: env.branch_name });
      return outcome.ok ? [] : [outcome.refusal.message];
    },
  },
];

describe.each(FORGE_ROWS)('on a forge a plugin serves: $row', ({ named, merged, clean }) => {
  const REMOTE_URL = 'https://forge.example/acme/app.git';
  const asked: unknown[] = [];
  let exec: { mockRestore(): void };

  beforeEach(async () => {
    asked.length = 0;
    await git(repo, 'remote', 'rename', 'upstream', 'origin');
    await git(join(root, 'remote.git'), 'symbolic-ref', 'HEAD', 'refs/heads/main');
    await commitDaysAgo('feature', 42);
    await git(env.working_path, 'push', '-q', 'origin', `HEAD:refs/heads/${env.branch_name}`);
    if (merged) await git(env.working_path, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    await git(repo, 'fetch', '-q', 'origin');
    await db.query(
      `UPDATE remote_agent_isolation_environments
       SET created_at = datetime('now', '-42 days'), workflow_id = $1 WHERE id = $2`,
      [named ? 'named' : env.workflow_id, env.id]
    );
    const originalExec = gitModule.execFileAsync;
    exec = spyOn(gitModule, 'execFileAsync').mockImplementation(async (file, args, options) =>
      file === 'git' && args.includes('get-url')
        ? { stdout: `${REMOTE_URL}\n`, stderr: '' }
        : originalExec(file, args, options)
    );
  });
  afterEach(() => exec.mockRestore());

  const answers = (answer: BranchPullRequests): void =>
    setBranchPullRequestSource(() => async query => {
      asked.push(query);
      return answer;
    });

  async function expectKept(kept: boolean): Promise<void> {
    expect(existsSync(env.working_path)).toBe(kept);
    expect(await status()).toBe(kept ? 'active' : 'destroyed');
  }

  test('an open pull request keeps it, and the reason says so', async () => {
    answers({ state: 'open', url: 'https://forge.example/acme/app/pull/7' });
    expect((await clean()).join()).toMatch(/PR is open|open PR on origin/);
    await expectKept(true);
    const commits = [await git(env.working_path, 'rev-parse', 'HEAD')];
    expect(asked).toEqual([{ remote: REMOTE_URL, branch: env.branch_name, commits, codebaseId }]);
  });

  test('a lookup that failed keeps it, and the reason names what failed', async () => {
    answers({ failure: { kind: 'timeout', message: 'forge plugin timed out' } });
    expect((await clean()).join()).toContain('forge plugin timed out');
    await expectKept(true);
  });

  test.each<[string, BranchPullRequests]>([
    ['no open pull request', NONE_OPEN],
    ['no forge', { state: 'no_forge' }],
    [
      'a plugin that cannot look up a commit',
      { ...NONE_OPEN, commits: { kind: 'unsupported', reason: 'update the plugin' } },
    ],
  ])('%s leaves it to Git, which removes it', async (_answer, answer) => {
    answers(answer);
    expect(await clean()).toEqual([]);
    await expectKept(false);
  });

  test('no open pull request does not cover a commit that was never pushed', async () => {
    await commitDaysAgo('unpushed', 42);
    answers(NONE_OPEN);
    await clean();
    await expectKept(true);
  });
});

test('--days keeps an old worktree whose last commit is recent, and says so', async () => {
  await git(repo, 'remote', 'rename', 'upstream', 'origin');
  await git(join(root, 'remote.git'), 'symbolic-ref', 'HEAD', 'refs/heads/main');
  await commitDaysAgo('work', 7);
  await git(env.working_path, 'push', '-q', 'origin', `HEAD:refs/heads/${env.branch_name}`);
  await db.query(
    `UPDATE remote_agent_isolation_environments SET created_at = datetime('now', '-42 days') WHERE id = $1`,
    [env.id]
  );

  expect(await cleanByDays(14)).toEqual(['its last commit is newer than 14 day(s)']);
  expect(await status()).toBe('active');
  expect(existsSync(env.working_path)).toBe(true);
  expect(await branchExists(env.branch_name)).toBe(true);
});

test('merged cleanup reports a gone checkout and leaves its worktrees and records alone', async () => {
  // A worktree outside the checkout survives the checkout's deletion, so the sweep could touch it.
  const outside = join(root, 'outside');
  await git(repo, 'worktree', 'add', '-q', '-b', 'outside', outside);
  const outsideEnv = await isolationDb.create({
    codebase_id: codebaseId,
    workflow_type: 'task',
    workflow_id: 'outside',
    working_path: outside,
    branch_name: toBranchName('outside'),
  });
  await rm(repo, { recursive: true, force: true });
  expect(existsSync(outside)).toBe(true);

  const outcome = await cleanupMergedWorktrees(codebaseId, repo);

  if (outcome.kind !== 'repository-gone' || outcome.released) {
    throw new Error(`Expected an unreleased gone repository, got ${JSON.stringify(outcome)}`);
  }
  expect(outcome.environments).toHaveLength(2);
  expect(outcome.environments).toContainEqual({
    branchName: env.branch_name,
    workingPath: env.working_path,
  });
  expect(outcome.environments).toContainEqual({ branchName: 'outside', workingPath: outside });
  expect(existsSync(join(outside, 'file'))).toBe(true);
  expect(await status()).toBe('active');
  expect((await isolationDb.getById(outsideEnv.id))?.status).toBe('active');
});

test('merged cleanup retires a worktree whose directory is gone from a repository that exists', async () => {
  // The fixture's repository has no merge remote (only `upstream`), so merge judgment
  // would keep the record for lack of one.
  await git(repo, 'worktree', 'remove', env.working_path);

  const result = await sweepMerged(codebaseId, repo);

  expect(result.skipped).toEqual([]);
  expect(result.errors).toEqual([]);
  expect(await status()).toBe('destroyed');
});

describe('releasing the worktrees of a gone repository', () => {
  const previousHome = process.env.ARCHON_HOME;
  let worktreeBase: string;
  beforeEach(async () => {
    // The project's worktree base lives under ARCHON_HOME: a scratch home in the fixture.
    process.env.ARCHON_HOME = join(root, 'home');
    worktreeBase = getWorktreeBase(toRepoPath(repo), { name: 'test/repo', storage_key: null }).base;
    await mkdir(worktreeBase, { recursive: true });
  });
  afterEach(() => {
    if (previousHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = previousHome;
  });

  async function registerWorktree(name: string, path: string): Promise<IsolationEnvironmentRow> {
    await git(repo, 'worktree', 'add', '-q', '-b', name, path);
    return isolationDb.create({
      codebase_id: codebaseId,
      workflow_type: 'task',
      workflow_id: name,
      working_path: path,
      branch_name: toBranchName(name),
    });
  }

  test('releases every record, deleting directories only inside the worktree base', async () => {
    const inBase = await registerWorktree('in-base', join(worktreeBase, 'in-base'));
    // Beside the base, not under it: a containment check widened to the base's parent
    // would delete it.
    const outside = await registerWorktree('outside', join(dirname(worktreeBase), 'outside'));
    // Containers on the same project are the isolation contract's, not this sweep's.
    const container = await isolationDb.create({
      codebase_id: codebaseId,
      workflow_type: 'task',
      workflow_id: 'container',
      provider: 'container',
      working_path: join(root, 'container-workspace'),
      branch_name: toBranchName('container'),
    });
    // A record inside the base that is a symlink to a directory outside it.
    const target = join(root, 'target');
    await mkdir(target);
    await writeFile(join(target, 'file'), 'kept');
    await symlink(target, join(worktreeBase, 'linked'));
    const linked = await isolationDb.create({
      codebase_id: codebaseId,
      workflow_type: 'task',
      workflow_id: 'linked',
      working_path: join(worktreeBase, 'linked'),
      branch_name: toBranchName('linked'),
    });
    await rm(repo, { recursive: true, force: true });

    const outcome = await cleanupMergedWorktrees(codebaseId, repo, { releaseGone: true });

    if (outcome.kind !== 'repository-gone' || !outcome.released) {
      throw new Error(`Expected a released gone repository, got ${JSON.stringify(outcome)}`);
    }
    const directories = Object.fromEntries(
      outcome.releases.map(release => [
        release.branchName,
        release.kind === 'released' ? release.directory : release.kind,
      ])
    );
    expect(directories).toEqual({
      // The fixture's own worktree sat inside the deleted repository.
      [env.branch_name]: 'already-gone',
      'in-base': 'removed',
      outside: 'kept-outside-base',
      linked: 'kept-outside-base',
    });
    for (const row of [env, inBase, outside, linked]) {
      expect((await isolationDb.getById(row.id))?.status).toBe('destroyed');
    }
    expect((await isolationDb.getById(container.id))?.status).toBe('active');
    expect(existsSync(inBase.working_path)).toBe(false);
    expect(existsSync(join(outside.working_path, 'file'))).toBe(true);
    expect(await readFile(join(target, 'file'), 'utf8')).toBe('kept');

    expect(await cleanupMergedWorktrees(codebaseId, repo, { releaseGone: true })).toEqual({
      kind: 'repository-gone',
      released: true,
      releases: [],
    });
  });

  test('keeps a record a live run holds', async () => {
    const inBase = await registerWorktree('in-base', join(worktreeBase, 'in-base'));
    await seedRunAt(inBase.working_path, 'running');
    await rm(repo, { recursive: true, force: true });

    const outcome = await cleanupMergedWorktrees(codebaseId, repo, { releaseGone: true });

    if (outcome.kind !== 'repository-gone' || !outcome.released) {
      throw new Error(`Expected a released gone repository, got ${JSON.stringify(outcome)}`);
    }
    expect(outcome.releases.find(release => release.branchName === 'in-base')?.kind).toBe('held');
    expect((await isolationDb.getById(inBase.id))?.status).toBe('active');
    expect(existsSync(join(inBase.working_path, 'file'))).toBe(true);
  });
});

test('merged cleanup retires locally and notes the kept published branch', async () => {
  await git(repo, 'remote', 'rename', 'upstream', 'origin');
  await git(join(root, 'remote.git'), 'symbolic-ref', 'HEAD', 'refs/heads/main');
  await git(repo, 'push', '-q', 'origin', env.branch_name);
  const ref = `refs/heads/${env.branch_name}`;
  const published = await git(repo, 'ls-remote', 'origin', ref);
  expect(published).toContain(ref);
  forgeAnswers({
    state: 'none_open',
    ended: [{ state: 'merged', headSha: await git(env.working_path, 'rev-parse', 'HEAD') }],
    commits: { kind: 'answered', unknown: false },
  });
  const result = await sweepMerged(codebaseId, repo);
  expect(result.removed).toEqual([env.branch_name]);
  expect(result.warnings).toEqual([]);
  expect(result.notes).toEqual([
    {
      branchName: env.branch_name,
      message: expect.stringContaining(`'origin/${env.branch_name}' kept`),
    },
  ]);
  expect(await status()).toBe('destroyed');
  expect(existsSync(env.working_path)).toBe(false);
  expect(await git(repo, 'ls-remote', 'origin', ref)).toBe(published);
});

test.each([
  { force: false, split: false },
  { force: true, split: true },
])(
  'local cleanup never deletes a remote ref and warns nothing (force=$force, split=$split)',
  async ({ force, split }) => {
    const pushRemote = split ? join(root, 'push.git') : join(root, 'remote.git');
    await git(repo, 'remote', 'add', 'origin', join(root, 'remote.git'));
    if (split) {
      await git(root, 'init', '--bare', '-q', pushRemote);
      await git(repo, 'remote', 'set-url', '--push', 'origin', pushRemote);
    }
    await git(repo, 'push', '-q', 'origin', env.branch_name);
    const ref = `refs/heads/${env.branch_name}`;
    const published = await git(repo, 'ls-remote', pushRemote, ref);
    expect(published).toContain(ref);
    const result = await removeEnvironment(env, {
      discardUncommittedWork: force,
      overrideHolders: force,
      deleteLocalBranch: true,
    });
    expect(result.worktreeRemoved).toBe(true);
    expect(result.branchDeleted).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(await status()).toBe('destroyed');
    expect(await git(repo, 'ls-remote', pushRemote, ref)).toBe(published);
  }
);

// Every value of each dimension, not every combination: force changes only the local
// removal, and split only which URL the remote check reads.
test.each([
  { force: false, split: false, tip: 'same' },
  { force: true, split: true, tip: 'same' },
  { force: false, split: true, tip: 'advanced' },
  { force: true, split: false, tip: 'absent' },
])(
  'remote cleanup retains a replacement published after commit (force=$force, split=$split, tip=$tip)',
  async ({ force, split, tip }) => {
    const published = tip !== 'absent';
    await git(repo, 'remote', 'add', 'origin', join(root, 'remote.git'));
    const pushRemote = split ? join(root, 'push.git') : join(root, 'remote.git');
    if (split) {
      await git(root, 'init', '--bare', '-q', pushRemote);
      await git(repo, 'remote', 'set-url', '--push', 'origin', pushRemote);
    }
    if (published) await git(repo, 'push', '-q', 'origin', env.branch_name);
    const originalOid = await git(repo, 'rev-parse', env.branch_name);
    const acquire = isolationDb.withCheckoutRemoval;
    let replacementOid = '';
    let replacementId = '';
    const claim = spyOn(isolationDb, 'withCheckoutRemoval').mockImplementation(
      async (observed, lease, remove) => {
        const result = await acquire(observed, lease, remove);
        expect(await status()).toBe('destroyed');
        const replacement = await provider.create(request());
        const registered = await isolationDb.create({
          codebase_id: codebaseId,
          provider: 'worktree',
          working_path: replacement.workingPath,
          branch_name: replacement.branchName,
          workflow_type: env.workflow_type,
          workflow_id: env.workflow_id,
          metadata: { ...worktreeRegistrationMetadata(replacement.metadata) },
        });
        replacementId = registered.id;
        if (tip === 'advanced')
          await git(replacement.workingPath, 'commit', '--allow-empty', '-qm', 'replacement');
        replacementOid = await git(replacement.workingPath, 'rev-parse', 'HEAD');
        await git(replacement.workingPath, 'push', '-q', 'origin', replacement.branchName);
        return result;
      }
    );
    try {
      const result = await removeEnvironment(env, {
        discardUncommittedWork: force,
        overrideHolders: force,
        deleteLocalBranch: true,
      });
      if (tip === 'advanced') expect(replacementOid).not.toBe(originalOid);
      else expect(replacementOid).toBe(originalOid);
      expect(await git(repo, 'ls-remote', pushRemote, `refs/heads/${env.branch_name}`)).toBe(
        `${replacementOid}\trefs/heads/${env.branch_name}`
      );
      expect((await isolationDb.getById(replacementId))?.status).toBe('active');
      expect(existsSync(env.working_path)).toBe(true);
      expect(result.worktreeRemoved).toBe(true);
      expect(result.warnings).toEqual([]);
    } finally {
      claim.mockRestore();
    }
  }
);

test('removal does no network work: it cannot prove registration ownership of a remote ref', async () => {
  const originalExec = gitModule.execFileAsync;
  const network: string[] = [];
  const exec = spyOn(gitModule, 'execFileAsync').mockImplementation(async (file, args, options) => {
    if (args.includes('push') || args.includes('ls-remote')) network.push(args.join(' '));
    return originalExec(file, args, options);
  });
  try {
    const result = await removeEnvironment(env, { deleteLocalBranch: true });
    expect(network).toEqual([]);
    expect(result.worktreeRemoved).toBe(true);
    expect(result.branchDeleted).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(await status()).toBe('destroyed');
  } finally {
    exec.mockRestore();
  }
});

describe('readRetainedRemoteBranch', () => {
  const read = () => readRetainedRemoteBranch(gitModule.toRepoPath(repo), env.branch_name);

  test('says nothing for a repository with no remote', async () => {
    await git(repo, 'remote', 'remove', 'upstream');
    expect(await read()).toBeNull();
  });

  test('says nothing for a branch that was never pushed', async () => {
    expect(await read()).toBeNull();
  });

  test('notes a branch that is on the remote', async () => {
    await git(repo, 'push', '-q', 'upstream', env.branch_name);
    expect(await read()).toContain(`'upstream/${env.branch_name}' kept`);
  });

  // The reason the read is live: GitHub deletes a merged head branch, and the sweep's
  // `--no-prune` fetch leaves its tracking ref behind.
  test('says nothing for a branch deleted on the remote whose tracking ref survives', async () => {
    await git(repo, 'push', '-q', 'upstream', env.branch_name);
    await git(repo, 'fetch', '-q', 'upstream');
    await git(join(root, 'remote.git'), 'branch', '-D', env.branch_name);
    expect(await git(repo, 'branch', '-r', '--list', `upstream/${env.branch_name}`)).not.toBe('');
    expect(await read()).toBeNull();
  });

  test('notes a remote it could not read, instead of failing', async () => {
    await git(repo, 'remote', 'set-url', 'upstream', join(root, 'missing.git'));
    expect(await read()).toContain("Could not check remote 'upstream'");
  });
});

test('ordinary cleanup accepts an unchanged legacy registration with joined codebase fields', async () => {
  const { worktree_registration_id, ...metadata } = env.metadata;
  await db.query('UPDATE remote_agent_isolation_environments SET metadata = $1 WHERE id = $2', [
    JSON.stringify(metadata),
    env.id,
  ]);
  const selected = (await isolationDb.listAllActiveWithCodebase()).find(row => row.id === env.id);
  if (!selected) throw new Error('Missing joined environment fixture');

  const result = await removeEnvironment(selected);

  expect(result.worktreeRemoved).toBe(true);
  expect(await status()).toBe('destroyed');
  expect(existsSync(env.working_path)).toBe(false);
});

test('ordinary cleanup keeps an existing branch the environment checked out', async () => {
  await git(repo, 'checkout', '-q', '-b', 'operator-work');
  await writeFile(join(repo, 'unpushed'), 'only copy');
  await git(repo, 'add', 'unpushed');
  await git(repo, 'commit', '-qm', 'unpushed');
  await git(repo, 'checkout', '-q', 'main');
  const tip = await git(repo, 'rev-parse', 'operator-work');
  const created = await provider.create({
    ...request(),
    identifier: 'operator-work',
    taskBranch: { kind: 'new', branch: toBranchName('operator-work') },
  });
  if (created.metadata.provenance !== 'created') throw new Error('Expected fresh creation');
  const existing = await isolationDb.create({
    codebase_id: codebaseId,
    workflow_type: 'task',
    workflow_id: 'operator-work',
    working_path: created.workingPath,
    branch_name: created.branchName,
    metadata: { ...worktreeRegistrationMetadata(created.metadata) },
  });

  const result = await removeEnvironment(existing);

  expect(result.worktreeRemoved).toBe(true);
  expect(result.branchDeleted).toBeNull();
  expect(await git(repo, 'rev-parse', 'operator-work')).toBe(tip);
});

test('ordinary cleanup removes a proven checkout under a symlinked base', async () => {
  await useSymlinkedBase();
  const result = await removeEnvironment(env);
  expect(result.worktreeRemoved).toBe(true);
  expect(existsSync(env.working_path)).toBe(false);
  expect(await status()).toBe('destroyed');
});

test('worktree sweep keeps a missing-path container discoverable for container cleanup', async () => {
  const container = await seedMissingPathContainer();
  await runScheduledCleanup();
  expect((await isolationDb.getById(container.id))?.status).toBe('active');
  expect((await isolationDb.listActiveContainerEnvironments()).map(row => row.id)).toContain(
    container.id
  );
});

test('conversation close retains a container and its conversation reference', async () => {
  const container = await seedMissingPathContainer();
  const conversationId = randomUUID();
  await db.query(
    `INSERT INTO remote_agent_conversations
      (id, platform_type, platform_conversation_id, codebase_id, isolation_env_id, cwd)
     VALUES ($1, 'github', $1, $2, $3, $4)`,
    [conversationId, codebaseId, container.id, container.working_path]
  );
  await expect(onConversationClosed('github', conversationId)).rejects.toThrow('not a worktree');
  expect((await isolationDb.getById(container.id))?.status).toBe('active');
  const { rows } = await db.query<{ isolation_env_id: string; cwd: string }>(
    'SELECT isolation_env_id, cwd FROM remote_agent_conversations WHERE id = $1',
    [conversationId]
  );
  expect(rows[0]).toEqual({ isolation_env_id: container.id, cwd: container.working_path });
});

async function seedMissingPathContainer(): Promise<IsolationEnvironmentRow> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO remote_agent_isolation_environments
      (id, codebase_id, provider, workflow_type, workflow_id, working_path, branch_name)
     VALUES ($1, $2, 'container', 'task', $1, $3, '')`,
    [id, codebaseId, join(root, 'missing-host-folder')]
  );
  const row = await isolationDb.getById(id);
  if (!row) throw new Error('Container fixture missing');
  return row;
}

/**
 * A worktree cleanup observes a registration, then retires it. These tests
 * re-register the same workflow between the two (an upsert keeps the row id), and
 * expect the replacement to stay active after the cleanup's retire write.
 */
describe('cleanup retires only the registration it observed', () => {
  const reRegister = (): Promise<IsolationEnvironmentRow> =>
    isolationDb.create({
      codebase_id: env.codebase_id,
      workflow_type: env.workflow_type,
      workflow_id: env.workflow_id,
      working_path: env.working_path,
      branch_name: toBranchName(env.branch_name),
      metadata: env.metadata,
    });

  /** Re-register at the claim or retirement boundary, using real conditional writes. */
  function racingStore(): {
    store: IIsolationStore;
    afterRetire: () => IsolationEnvironmentRow | null | undefined;
    replacement: () => IsolationEnvironmentRow | undefined;
  } {
    const real = isolationDb.createIsolationStore();
    let replacement: IsolationEnvironmentRow | undefined;
    let after: IsolationEnvironmentRow | null | undefined;
    return {
      store: {
        ...real,
        withCheckoutRemoval: async (observed, lease, remove) => {
          if (!replacement) replacement = await reRegister();
          try {
            return await real.withCheckoutRemoval(observed, lease, remove);
          } finally {
            after = await isolationDb.getById(replacement.id);
          }
        },
      },
      afterRetire: () => after,
      replacement: () => replacement,
    };
  }

  function expectReplacementActive(
    after: IsolationEnvironmentRow | null | undefined,
    replacement: IsolationEnvironmentRow | undefined
  ): void {
    expect(replacement?.id).toBe(env.id);
    expect(after?.status).toBe('active');
    expect(after?.metadata.worktree_registration_id).toBe(
      replacement?.metadata.worktree_registration_id
    );
  }

  // A window no worktree is stale in: the stale sweep only reconciles.
  test('stale cleanup reconciles only the observed missing registration', async () => {
    await git(repo, 'worktree', 'remove', '--force', env.working_path);
    const acquire = isolationDb.withCheckoutRemoval;
    const update = isolationDb.updateStatus;
    let replacement: IsolationEnvironmentRow | undefined;
    const racingMark = spyOn(isolationDb, 'withCheckoutRemoval').mockImplementation(
      async (observed, lease, remove) => {
        if (observed.id === env.id) replacement = await reRegister();
        return acquire(observed, lease, remove);
      }
    );
    const racingUpdate = spyOn(isolationDb, 'updateStatus').mockImplementation(async (id, next) => {
      if (id === env.id && next === 'destroyed') replacement = await reRegister();
      await update(id, next);
    });
    try {
      await sweepStaleCleanup(36500);
    } finally {
      racingMark.mockRestore();
      racingUpdate.mockRestore();
    }
    expectReplacementActive(await isolationDb.getById(env.id), replacement);
  });

  test.each([false, true])('refuses post-reload replacement with force=%s', async force => {
    const getCodebase = codebaseDb.getCodebase;
    let replacement: IsolationEnvironmentRow | undefined;
    const racing = spyOn(codebaseDb, 'getCodebase').mockImplementation(async id => {
      replacement = await reRegister();
      return getCodebase(id);
    });
    try {
      await expect(
        removeEnvironment(env, { discardUncommittedWork: force, overrideHolders: force })
      ).rejects.toBeInstanceOf(WorktreeRegistrationChangedError);
    } finally {
      racing.mockRestore();
    }
    expectReplacementActive(await isolationDb.getById(env.id), replacement);
    expect(existsSync(env.working_path)).toBe(true);
    expect(await git(repo, 'branch', '--list', env.branch_name)).not.toBe('');
  });

  test('conversation close refuses a registration replaced after selection', async () => {
    const conversationId = randomUUID();
    await db.query(
      `INSERT INTO remote_agent_conversations
      (id, platform_type, platform_conversation_id, codebase_id, isolation_env_id, cwd)
      VALUES ($1, 'github', $1, $2, $3, $4)`,
      [conversationId, codebaseId, env.id, env.working_path]
    );
    const readUse = envUsersDb.readCheckoutHolders;
    let replacement: IsolationEnvironmentRow | undefined;
    const racing = spyOn(envUsersDb, 'readCheckoutHolders').mockImplementation(async (...args) => {
      replacement ??= await reRegister();
      return readUse(...args);
    });
    try {
      await expect(onConversationClosed('github', conversationId)).rejects.toThrow(
        'changed during cleanup'
      );
    } finally {
      racing.mockRestore();
    }
    expectReplacementActive(await isolationDb.getById(env.id), replacement);
    expect(existsSync(env.working_path)).toBe(true);
    expect(await git(repo, 'branch', '--list', env.branch_name)).not.toBe('');
    const { rows } = await db.query<{ isolation_env_id: string; cwd: string }>(
      'SELECT isolation_env_id, cwd FROM remote_agent_conversations WHERE id = $1',
      [conversationId]
    );
    expect(rows[0]).toEqual({ isolation_env_id: env.id, cwd: env.working_path });
  });

  test('scheduled missing-path cleanup refuses a registration replaced after selection', async () => {
    await git(repo, 'worktree', 'remove', env.working_path);
    const readUse = envUsersDb.readCheckoutHolders;
    let replacement: IsolationEnvironmentRow | undefined;
    const racing = spyOn(envUsersDb, 'readCheckoutHolders').mockImplementation(async id => {
      replacement ??= await reRegister();
      return readUse(id);
    });
    try {
      const report = await runScheduledCleanup();
      expect(report.removed).toEqual([]);
      expect(report.errors).toContainEqual({
        id: env.id,
        error: expect.stringContaining('changed during cleanup'),
      });
    } finally {
      racing.mockRestore();
    }
    expectReplacementActive(await isolationDb.getById(env.id), replacement);
    expect(await git(repo, 'branch', '--list', env.branch_name)).not.toBe('');
  });

  test('registration replacement is refused while removal holds the claim', async () => {
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const destroy = spyOn(getIsolationProvider(), 'destroy').mockImplementation(async () => {
      entered.resolve();
      await finish.promise;
      return {
        worktreeRemoved: false,
        directoryClean: false,
        branchDeleted: null,
        warnings: [],
      };
    });
    const removal = removeEnvironment(env);
    try {
      await entered.promise;
      await expect(reRegister()).rejects.toBeInstanceOf(WorktreeRemovalInProgressError);
      expect((await isolationDb.getById(env.id))?.metadata.worktree_registration_id).toBe(
        env.metadata.worktree_registration_id
      );
    } finally {
      finish.resolve();
      await removal;
      destroy.mockRestore();
    }
    const replacement = await reRegister();
    expectReplacementActive(await isolationDb.getById(env.id), replacement);
    expect(existsSync(env.working_path)).toBe(true);
  });

  test('run reclaim of a vanished checkout', async () => {
    await git(repo, 'worktree', 'remove', '--force', env.working_path);
    const { store: racing, afterRetire, replacement } = racingStore();
    await expect(reclaimRunWorktree(run, racing)).rejects.toThrow('changed during cleanup');
    expectReplacementActive(afterRetire(), replacement());
  });

  test('guarded run reclaim keeps the checkout', async () => {
    const { store: racing, afterRetire, replacement } = racingStore();
    await expect(reclaimRunWorktree(run, racing)).rejects.toThrow('changed during cleanup');
    expectReplacementActive(afterRetire(), replacement());
    expect(existsSync(env.working_path)).toBe(true);
    expect(await git(repo, 'branch', '--list', env.branch_name)).not.toBe('');
  });
});

describe('merged cleanup of an ended run whose work is on the remote or was never kept', () => {
  const readers = () => ({
    getCodebase: codebaseDb.getCodebase,
    isConversationCheckout: envUsersDb.isConversationCheckout,
  });
  const assess = () =>
    assessCompletedRunWorktree({ ...run, status: 'completed' }, store, readers());
  const remoteRefs = () => git(repo, 'ls-remote', 'origin');

  beforeEach(async () => {
    await git(repo, 'remote', 'rename', 'upstream', 'origin');
    await git(join(root, 'remote.git'), 'symbolic-ref', 'HEAD', 'refs/heads/main');
  });

  /**
   * What an inspect stage leaves: HEAD detached on a pull request's commit, the run's
   * branch still at its base, and the commit on the remote only under the forge's PR ref.
   */
  async function checkOutPullRequestHead(published: boolean): Promise<void> {
    await git(env.working_path, 'checkout', '-q', '--detach');
    await writeFile(join(env.working_path, 'pr-change'), 'pr');
    await git(env.working_path, 'add', 'pr-change');
    await git(env.working_path, 'commit', '-qm', 'pr change');
    if (published) await git(env.working_path, 'push', '-q', 'origin', 'HEAD:refs/pull/1/head');
  }

  test('a run left on a commit only a pull request ref reaches is released and swept, keeping the ref', async () => {
    await checkOutPullRequestHead(true);
    const before = await remoteRefs();
    expect(before).toContain('refs/pull/1/head');
    expect(await assess()).toEqual({ disposition: 'release' });

    const result = await sweepMerged(codebaseId, repo);

    expect(result).toMatchObject({ errors: [], skipped: [], removed: [env.branch_name] });
    expect(result.warnings).toEqual([]);
    expect(await status()).toBe('destroyed');
    expect(existsSync(env.working_path)).toBe(false);
    expect(await remoteRefs()).toBe(before);
  });

  test('a run that starts between the check and the removal claim keeps the checkout', async () => {
    await checkOutPullRequestHead(true);
    const claim = isolationDb.withCheckoutRemoval;
    let started = '';
    const racing = spyOn(isolationDb, 'withCheckoutRemoval').mockImplementation(
      async (observed, lease, remove) => {
        started = await seedRunAt(env.working_path, 'running');
        return claim(observed, lease, remove);
      }
    );
    try {
      const result = await sweepMerged(codebaseId, repo);
      expect(result.removed).toEqual([]);
      expect(result.errors).toEqual([]);
      expect(result.skipped).toEqual([
        {
          branchName: env.branch_name,
          reason: `run ${started.slice(0, 8)} is running; checkout kept`,
        },
      ]);
    } finally {
      racing.mockRestore();
    }
    expect(existsSync(env.working_path)).toBe(true);
    expect(await status()).toBe('active');
    expect((await isolationDb.getById(env.id))?.metadata).not.toHaveProperty(
      'worktree_removal_owner'
    );
  });

  test('the scheduled sweep removes it too', async () => {
    await checkOutPullRequestHead(true);
    const report = await runScheduledCleanup();
    expect(report.removed).toContain(`${env.id} (on remote)`);
    expect(await status()).toBe('destroyed');
  });

  test('the scheduled sweep leaves it when a conversation works in it', async () => {
    await checkOutPullRequestHead(true);
    await bindConversation(env.id, env.working_path);
    const report = await runScheduledCleanup();
    expect(report.removed).not.toContain(`${env.id} (on remote)`);
    expect(await status()).toBe('active');
  });

  test.each([
    {
      keep: 'a commit on no remote',
      arrange: () => checkOutPullRequestHead(false),
      reason: () =>
        `1 unpushed commit(s); remove it explicitly with archon isolation complete --branch ${env.branch_name} --force`,
    },
    {
      keep: 'an untracked file of its own',
      arrange: async () => {
        await checkOutPullRequestHead(true);
        await writeFile(join(env.working_path, 'notes.md'), 'agent notes');
      },
      reason: () => 'has uncommitted changes',
    },
    {
      keep: 'a failed run that may resume',
      arrange: async () => {
        await checkOutPullRequestHead(true);
        failedRun = await seedRunAt(env.working_path, 'failed');
      },
      reason: () => `run ${failedRun.slice(0, 8)} is failed`,
    },
    {
      keep: 'a branch the run was not generated for',
      arrange: async () => {
        await checkOutPullRequestHead(true);
        await db.query(
          "UPDATE remote_agent_isolation_environments SET workflow_id = 'named' WHERE id = $1",
          [env.id]
        );
      },
      reason: () => 'no cleanup evidence covers all local tips',
    },
  ])('$keep keeps the worktree, with the reason', async ({ arrange, reason }) => {
    await arrange();
    const before = await remoteRefs();

    const result = await sweepMerged(codebaseId, repo);

    expect(result).toMatchObject({
      errors: [],
      removed: [],
      skipped: [{ branchName: env.branch_name, reason: expect.stringContaining(reason()) }],
    });
    expect(existsSync(env.working_path)).toBe(true);
    expect(await status()).toBe('active');
    expect(await remoteRefs()).toBe(before);
  });
  let failedRun = '';
  const DAY = 24 * 60 * 60 * 1000;

  test('a commit whose remote branch was deleted is kept, though its tracking ref survives', async () => {
    // An old commit, so the age sweep sees the worktree as stale too.
    const old = new Date(Date.now() - 30 * DAY).toISOString();
    process.env.GIT_COMMITTER_DATE = old;
    process.env.GIT_AUTHOR_DATE = old;
    try {
      await checkOutPullRequestHead(false);
    } finally {
      delete process.env.GIT_COMMITTER_DATE;
      delete process.env.GIT_AUTHOR_DATE;
    }
    await git(env.working_path, 'push', '-q', 'origin', 'HEAD:refs/heads/gone');
    await git(join(root, 'remote.git'), 'update-ref', '-d', 'refs/heads/gone');
    // Not pruned: the tracking ref still claims the commit is on the remote.
    expect(await git(repo, 'branch', '--remotes')).toContain('origin/gone');

    const result = await sweepMerged(codebaseId, repo);

    expect(result).toMatchObject({
      errors: [],
      removed: [],
      skipped: [
        {
          branchName: env.branch_name,
          reason: expect.stringContaining('1 unpushed commit(s)'),
        },
      ],
    });
    expect(existsSync(env.working_path)).toBe(true);
    expect(await status()).toBe('active');

    // Completion and the age sweep read the same coverage: the tracking ref proves nothing.
    expect(await assess()).toEqual({
      disposition: 'retained',
      reason: 'unpushed_commits',
      detail: '1 commit(s) on no remote',
    });
    await db.query(
      `UPDATE remote_agent_isolation_environments SET created_at = datetime('now', '-30 days') WHERE id = $1`,
      [env.id]
    );
    const scheduled = await runScheduledCleanup();
    expect(scheduled.removed.filter(entry => entry.startsWith(env.id))).toEqual([]);
    expect(existsSync(env.working_path)).toBe(true);
    expect(await status()).toBe('active');
  });

  test("the sweep's fetch deletes no tracking ref, even with prune configured", async () => {
    await git(repo, 'push', '-q', 'origin', 'main:refs/heads/maintenance');
    await git(join(root, 'remote.git'), 'update-ref', '-d', 'refs/heads/maintenance');
    await git(repo, 'config', 'fetch.prune', 'true');
    await git(repo, 'config', 'remote.origin.prune', 'true');

    await sweepMerged(codebaseId, repo);

    expect(await git(repo, 'branch', '--remotes')).toContain('origin/maintenance');
  });

  test('a commit the remote rewound off its base is kept, though the local tracking base still has it', async () => {
    await git(env.working_path, 'checkout', '-q', '--detach');
    await writeFile(join(env.working_path, 'landed'), 'landed');
    await git(env.working_path, 'add', 'landed');
    await git(env.working_path, 'commit', '-qm', 'landed on main');
    const landed = await git(env.working_path, 'rev-parse', 'HEAD');
    await git(env.working_path, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    // The remote rewinds main; nothing here fetches, so origin/main still holds the commit.
    await git(join(root, 'remote.git'), 'update-ref', 'refs/heads/main', cutFrom);
    expect(await git(repo, 'rev-parse', 'refs/remotes/origin/main')).toBe(landed);

    const result = await sweepMerged(codebaseId, repo);

    expect(result).toMatchObject({
      errors: [],
      removed: [],
      skipped: [
        {
          branchName: env.branch_name,
          reason: expect.stringContaining('1 unpushed commit(s)'),
        },
      ],
    });
    expect(existsSync(env.working_path)).toBe(true);
  });

  test('open asks that will hand over the checkout keep it until they close', async () => {
    const asking = await seedOpenAsks();

    // The branch never left its base, so Git alone proves it merged.
    const held = await sweepMerged(codebaseId, repo);
    expect(held.removed).toEqual([]);
    expect(held.skipped).toEqual([
      {
        branchName: env.branch_name,
        reason: expect.stringContaining(
          `run ${asking.slice(0, 8)} left open asks that will hand over this checkout`
        ),
      },
    ]);
    expect(existsSync(env.working_path)).toBe(true);

    await db.query("UPDATE remote_agent_item_asks SET closed_as = 'withdrawn' WHERE run_id = $1", [
      asking,
    ]);
    expect((await sweepMerged(codebaseId, repo)).removed).toEqual([env.branch_name]);
    expect(existsSync(env.working_path)).toBe(false);
  });

  test('open asks that arrive while the removal claim is held keep the checkout', async () => {
    // Nothing is open when the sweep judges eligibility; the asks appear once the claim
    // is committed, before the lease reads the holders inside it.
    let asking = '';
    const racing = holderAtClaim(async () => {
      asking = await seedOpenAsks();
    }, 'after');
    try {
      const result = await sweepMerged(codebaseId, repo);
      expect(result.removed).toEqual([]);
      expect(result.errors).toEqual([]);
      expect(result.skipped).toEqual([
        {
          branchName: env.branch_name,
          reason: expect.stringContaining(
            `run ${asking.slice(0, 8)} left open asks that will hand over this checkout`
          ),
        },
      ]);
    } finally {
      racing.mockRestore();
    }
    expect(existsSync(env.working_path)).toBe(true);
    expect(await status()).toBe('active');
    expect((await isolationDb.getById(env.id))?.metadata).not.toHaveProperty(
      'worktree_removal_owner'
    );
  });
});

describe('a checkout someone holds is never removed', () => {
  const claimLeftover = async () =>
    (await isolationDb.getById(env.id))?.metadata[WORKTREE_REMOVAL_OWNER];

  test('abandon keeps a checkout a run started on after the pre-check', async () => {
    const racing = holderAtClaim(() => seedRunAt(env.working_path, 'running'));
    try {
      await expect(reclaimRunWorktree(run, store)).rejects.toThrow('is running; checkout kept');
    } finally {
      racing.mockRestore();
    }
    expect(existsSync(env.working_path)).toBe(true);
    expect(await status()).toBe('active');
    expect(await claimLeftover()).toBeUndefined();
  });

  test("abandon keeps a checkout another run's open asks will hand over", async () => {
    const asking = await seedOpenAsks();
    await expect(reclaimRunWorktree(run, store)).rejects.toThrow(
      `run ${asking.slice(0, 8)} left open asks that will hand over this checkout`
    );
    expect(existsSync(env.working_path)).toBe(true);
    expect(await status()).toBe('active');
  });

  test('stale cleanup keeps the record of a vanished checkout a run started on after the pre-check', async () => {
    await git(repo, 'worktree', 'remove', '--force', env.working_path);
    const racing = holderAtClaim(() => seedRunAt(env.working_path, 'running'));
    try {
      const [project] = (await sweepStaleCleanup(36500)).projects;
      expect(project).toMatchObject({ ghostsReconciled: 0 });
      expect(project?.error).toBeUndefined();
    } finally {
      racing.mockRestore();
    }
    expect(await status()).toBe('active');
  });

  /** Remove the project as the assistant's `projectRemove` tool does, over the real store and removal. */
  async function chatRemove(): Promise<OperationToolReply> {
    const { invokeOperationTool } = await import('../../orchestrator/operation-tools');
    const { operatorOperations } = await import('../../operations/operator-operations');
    const { deleteProject } = await import('../../operations/project-delete');
    return invokeOperationTool(
      operatorOperations,
      operatorDepsWith({
        projects: depsWith<OperatorDeps['projects']>(
          { codebases: codebaseDb, deleteProject },
          'project dep'
        ),
      }),
      'projectRemove',
      { project: 'test/repo' },
      { kind: 'operator' },
      MODEL_SURFACES.chat
    );
  }

  /** What `deleteProject` reads of the project, registered at `path`. */
  const project = (path: string) => ({
    id: codebaseId,
    name: 'test/repo',
    default_cwd: path,
    kind: 'repo' as const,
    storage_key: null,
    repository_url: null,
  });

  /** The refusal the assistant reads. */
  function refusalMessage(reply: OperationToolReply): string {
    if (reply.ok || !('refusal' in reply)) throw new Error('The removal was not refused.');
    return reply.refusal.message;
  }

  test("the chat tool removes the project's worktrees from disk", async () => {
    const reply = await chatRemove();
    expect(reply).toMatchObject({ ok: true });
    expect(existsSync(env.working_path)).toBe(false);
    expect(await codebaseDb.getCodebase(codebaseId)).toBeNull();
  });

  test('a project stored with a relative path keeps its worktrees and is refused with its repair, forced or not', async () => {
    const { deleteProject, ProjectWorktreeCleanupError } = await import(
      '../../operations/project-delete'
    );
    const relative = project('code/repo');
    for (const force of [false, true]) {
      const refused = await deleteProject(relative, { force }).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(ProjectWorktreeCleanupError);
      expect((refused as Error).message).toContain('archon project move --project test/repo');
    }
    expect(existsSync(env.working_path)).toBe(true);
    expect(await status()).toBe('active');
    expect(await codebaseDb.getCodebase(codebaseId)).not.toBeNull();
  });

  test('project deletion keeps a worktree whose edits only an index flag hides', async () => {
    const { deleteProject, ProjectWorktreeCleanupError } = await import(
      '../../operations/project-delete'
    );
    await git(env.working_path, 'update-index', '--skip-worktree', 'file');
    await writeFile(join(env.working_path, 'file'), 'hidden edit');
    expect(await git(env.working_path, 'status', '--porcelain')).toBe('');

    const error = await deleteProject(project(repo)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProjectWorktreeCleanupError);
    expect((error as Error).message).toContain('git ls-files -v');
    expect(await readFile(join(env.working_path, 'file'), 'utf8')).toBe('hidden edit');
    expect(await status()).toBe('active');
    expect(await codebaseDb.getCodebase(codebaseId)).not.toBeNull();
  });

  /**
   * The project as Archon's own clone: `default_cwd` names its managed `source/`
   * (`ARCHON_HOME/workspaces/test/repo` is a link to the fixture's root here).
   */
  async function asManagedClone(): Promise<{ clone: string; restore: () => void }> {
    const home = join(base, `home-${randomUUID()}`);
    const projectRoot = join(home, 'workspaces', 'test', 'repo');
    await mkdir(dirname(projectRoot), { recursive: true });
    await symlink(root, projectRoot);
    const previous = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = home;
    const clone = join(projectRoot, 'source');
    await db.query('UPDATE remote_agent_codebases SET default_cwd = $1 WHERE id = $2', [
      clone,
      codebaseId,
    ]);
    return {
      clone,
      restore: () => {
        if (previous === undefined) delete process.env.ARCHON_HOME;
        else process.env.ARCHON_HOME = previous;
      },
    };
  }

  test("the chat tool removes Archon's clone with its worktrees and row", async () => {
    const { restore } = await asManagedClone();
    try {
      const reply = await chatRemove();
      expect(reply).toMatchObject({ ok: true });
    } finally {
      restore();
    }
    expect(existsSync(env.working_path)).toBe(false);
    expect(existsSync(join(repo, 'file'))).toBe(false);
    expect(await codebaseDb.getCodebase(codebaseId)).toBeNull();
  });

  test("the chat tool keeps Archon's clone while a run works in it without a worktree", async () => {
    const { clone, restore } = await asManagedClone();
    const holder = await seedRunAt(clone, 'running');
    try {
      const reply = await chatRemove();
      expect(refusalMessage(reply)).toContain(`its checkout: run ${holder.slice(0, 8)} is running`);
    } finally {
      restore();
    }
    expect(existsSync(join(repo, 'file'))).toBe(true);
    expect(existsSync(env.working_path)).toBe(true);
    expect(await status()).toBe('active');
    expect(await codebaseDb.getCodebase(codebaseId)).not.toBeNull();
  });

  test("an unforced deletion keeps Archon's clone while another project is registered inside it by its real path", async () => {
    const { deleteProject, ProjectCloneHoldsOtherCheckoutsError } = await import(
      '../../operations/project-delete'
    );
    // The clone is recorded through the symlinked workspaces root; the nested project and
    // its idle repo-local worktree by their real paths, with nothing holding them.
    const { clone, restore } = await asManagedClone();
    const nested = join(repo, 'nested');
    await initRepo(nested);
    await git(nested, 'commit', '-q', '--allow-empty', '-m', 'nested');
    const nestedWorktree = join(nested, '.worktrees', 'idle');
    await git(nested, 'worktree', 'add', '-q', '-b', 'idle', nestedWorktree);
    await writeFile(join(nestedWorktree, 'uncommitted'), 'work');
    const nestedId = randomUUID();
    await db.query(
      `INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ($1, 'test/nested', $2)`,
      [nestedId, nested]
    );
    const foreign = await isolationDb.create({
      codebase_id: nestedId,
      workflow_type: 'task',
      workflow_id: 'idle',
      working_path: nestedWorktree,
      branch_name: toBranchName('idle'),
    });
    try {
      const refused = await deleteProject(project(clone)).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(ProjectCloneHoldsOtherCheckoutsError);
      expect((refused as Error).message).toContain('test/nested');
      expect((refused as Error).message).toContain(foreign.id);
      expect(existsSync(join(nestedWorktree, 'uncommitted'))).toBe(true);
      expect(existsSync(env.working_path)).toBe(true);
      expect(await status()).toBe('active');
      expect(await codebaseDb.getCodebase(codebaseId)).not.toBeNull();

      // Force removes the clone with what it holds, as before.
      await deleteProject(project(clone), { force: true });
    } finally {
      restore();
    }
    expect(existsSync(join(repo, 'file'))).toBe(false);
    expect(await codebaseDb.getCodebase(codebaseId)).toBeNull();
  });

  test("a registration replaced by a self-referential symlink does not keep Archon's clone", async () => {
    const { deleteProject } = await import('../../operations/project-delete');
    const { clone, restore } = await asManagedClone();
    // An unrelated project and worktree whose paths now loop: neither can be a checkout.
    const loop = join(base, `loop-${randomUUID()}`);
    await symlink(loop, loop);
    const otherId = randomUUID();
    await db.query(
      `INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ($1, 'test/loop', $2)`,
      [otherId, loop]
    );
    await isolationDb.create({
      codebase_id: otherId,
      workflow_type: 'task',
      workflow_id: 'loop',
      working_path: loop,
      branch_name: toBranchName('loop'),
    });
    try {
      await deleteProject(project(clone));
    } finally {
      restore();
    }
    expect(existsSync(join(repo, 'file'))).toBe(false);
    expect(await codebaseDb.getCodebase(codebaseId)).toBeNull();
    expect(await codebaseDb.getCodebase(otherId)).not.toBeNull();
  });

  test("a run in a sibling named like Archon's clone does not keep it; one inside it does", async () => {
    const { deleteProject, ProjectCheckoutsHeldError } = await import(
      '../../operations/project-delete'
    );
    const { clone, restore } = await asManagedClone();
    // Host paths: `source-sibling` shares the clone's prefix but is not inside it. The sibling's
    // run belongs to no project: any live run of the project itself holds it, wherever it works.
    const sibling = await seedRunAt(`${clone}-sibling`, 'running', null);
    await mkdir(join(clone, 'src'));
    const inside = await seedRunAt(join(clone, 'src'), 'running');
    try {
      const refused = await deleteProject(project(clone)).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(ProjectCheckoutsHeldError);
      expect((refused as Error).message).toContain(inside.slice(0, 8));
      expect((refused as Error).message).not.toContain(sibling.slice(0, 8));
      await db.query("UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1", [
        inside,
      ]);
      await deleteProject(project(clone));
    } finally {
      restore();
    }
    expect(existsSync(join(repo, 'file'))).toBe(false);
    expect(await codebaseDb.getCodebase(codebaseId)).toBeNull();
  });

  test('the chat tool refuses while a run holds one of its worktrees', async () => {
    const holder = await seedRunAt(env.working_path, 'running');
    const reply = await chatRemove();
    expect(refusalMessage(reply)).toContain(`run ${holder.slice(0, 8)} is running`);
    expect(refusalMessage(reply)).toContain(
      `archon project remove --project ${codebaseId} --force`
    );
    expect(existsSync(env.working_path)).toBe(true);
    expect(await status()).toBe('active');
    expect(await codebaseDb.getCodebase(codebaseId)).not.toBeNull();
  });
});

describe('merged cleanup of a worktree whose only change is an untracked copyFiles copy', () => {
  let copiedCreationId: string;

  beforeEach(async () => {
    // The main checkout's `settings.json` is not ignored, so its copy shows as untracked.
    await writeFile(join(repo, 'settings.json'), '{"a":1}\n');
    const config = async () => ({ ...(await worktreeConfig()), copyFiles: ['settings.json'] });
    configureIsolation(config);
    const copied = await new WorktreeProvider(config).create({
      ...request(),
      identifier: 'copied',
    });
    if (copied.metadata.provenance !== 'created') throw new Error('Expected fresh creation');
    copiedCreationId = copied.metadata.creationId;
    await db.query('DELETE FROM remote_agent_isolation_environments WHERE id = $1', [env.id]);
    env = await isolationDb.create({
      codebase_id: codebaseId,
      workflow_type: 'task',
      workflow_id: 'copied',
      working_path: copied.workingPath,
      branch_name: copied.branchName,
      metadata: { ...worktreeRegistrationMetadata(copied.metadata) },
    });
    // The branch never left main, so Git proves it merged.
    await git(repo, 'remote', 'rename', 'upstream', 'origin');
    await git(join(root, 'remote.git'), 'symbolic-ref', 'HEAD', 'refs/heads/main');
  });

  const expectKept = (result: Awaited<ReturnType<typeof sweepMerged>>, reason: string) => {
    expect(result).toMatchObject({
      errors: [],
      removed: [],
      skipped: [{ branchName: env.branch_name, reason }],
    });
    expect(existsSync(env.working_path)).toBe(true);
  };

  // What counts is the copy as it was made; the main checkout's file later does not.
  test('an untouched copy is removed, though the main source changed since', async () => {
    await writeFile(join(repo, 'settings.json'), '{"a":2}\n');
    const result = await sweepMerged(codebaseId, repo);
    expect(result).toMatchObject({ errors: [], skipped: [], removed: [env.branch_name] });
    expect(existsSync(env.working_path)).toBe(false);
    expect(await status()).toBe('destroyed');
  });

  test('an edited copy is work that keeps the worktree, though the main source now matches it', async () => {
    await writeFile(join(env.working_path, 'settings.json'), '{"a":"edited"}\n');
    await writeFile(join(repo, 'settings.json'), '{"a":"edited"}\n');
    expectKept(await sweepMerged(codebaseId, repo), 'has uncommitted changes');
  });

  test('without a copy record, as before it existed, the copy keeps the worktree', async () => {
    const { gitDir } = await getGitCheckoutIdentity(env.working_path);
    await rm(join(gitDir, 'archon-copied-files.json'));

    expectKept(await sweepMerged(codebaseId, repo), 'has uncommitted changes');
  });

  test('a submodule keeps the copy counted as work, as Git would refuse the checkout anyway', async () => {
    const lib = join(root, 'lib');
    await initRepo(lib);
    await writeFile(join(lib, '.gitignore'), 'notes\n');
    await writeFile(join(lib, 'lib'), 'lib');
    await git(lib, 'add', '.');
    await git(lib, 'commit', '-qm', 'lib');
    await git(
      env.working_path,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      lib,
      'lib'
    );
    await git(env.working_path, 'commit', '-qm', 'add submodule');
    await git(env.working_path, 'push', '-q', 'origin', 'HEAD:main');
    // Ignored inside the submodule, so no status shows it; one --force would discard it.
    await writeFile(join(env.working_path, 'lib', 'notes'), 'local notes');

    expectKept(await sweepMerged(codebaseId, repo), 'has uncommitted changes');
    expect(await readFile(join(env.working_path, 'lib', 'notes'), 'utf8')).toBe('local notes');
    expect(await readFile(join(env.working_path, 'settings.json'), 'utf8')).toBe('{"a":1}\n');
    expect(await status()).toBe('active');
  });

  test('completed-run release, which never asks about a PR, still counts the copy as work', async () => {
    run.working_path = env.working_path;
    run.metadata = { owned_worktree: { envId: env.id, creationId: copiedCreationId } };

    expect(
      await assessCompletedRunWorktree({ ...run, status: 'completed' }, store, {
        getCodebase: codebaseDb.getCodebase,
        isConversationCheckout: envUsersDb.isConversationCheckout,
      })
    ).toEqual({
      disposition: 'retained',
      reason: 'uncommitted_changes',
      detail: 'has uncommitted changes',
    });
  });
});

describe('a refusal for kept work names what keeps it', () => {
  const uncommittedWork = async () => {
    const outcome = await completeBranch({ branch: env.branch_name });
    if (outcome.ok) throw new Error('Expected completion to be blocked');
    expect(outcome.refusal.code).toBe('completion_blocked');
    // Remote and PR checks may add blockers of their own.
    const blockers = 'blockers' in outcome.refusal ? outcome.refusal.blockers : [];
    return blockers.find(blocker => blocker.reason === 'uncommitted_work')?.message;
  };

  test.each(['--assume-unchanged', '--skip-worktree'])(
    'cleanup and completion refuse an edit only a %s flag hides, and say forcing discards it',
    async flag => {
      await git(env.working_path, 'update-index', flag, 'file');
      await writeFile(join(env.working_path, 'file'), 'hidden edit');
      expect(await git(env.working_path, 'status', '--porcelain')).toBe('');
      const flagged = ['skip-worktree or assume-unchanged', 'git ls-files -v', 'discards'];

      const check = await checkRemoval(env, toRepoPath(repo), { kind: 'merged' });
      for (const text of flagged) expect(check.blocker?.display).toContain(text);
      const { outcome } = await removeEnvironment(env);
      if (outcome.kind !== 'refused' || !('work' in outcome)) throw new Error('Expected kept work');
      expect(outcome.work).toBe('flagged_file');
      for (const text of flagged) expect(outcome.reason).toContain(text);
      const blocker = await uncommittedWork();
      for (const text of flagged) expect(blocker).toContain(text);

      expect(await readFile(join(env.working_path, 'file'), 'utf8')).toBe('hidden edit');
      expect(await status()).toBe('active');
    }
  );

  test('an ordinary edit keeps its refusal', async () => {
    await writeFile(join(env.working_path, 'file'), 'visible edit');

    expect((await removeEnvironment(env)).outcome).toEqual({
      kind: 'refused',
      work: 'status',
      reason: 'has uncommitted changes',
    });
    expect(await uncommittedWork()).toBe('worktree has uncommitted changes');
    expect(await status()).toBe('active');
  });
});

describe('completing a branch whose work was squash-merged', () => {
  const remoteGit = (...args: string[]) => git(join(root, 'remote.git'), ...args);
  const commitFile = async (file: string): Promise<string> => {
    await writeFile(join(env.working_path, file), file);
    await git(env.working_path, 'add', file);
    await git(env.working_path, 'commit', '-qm', `add ${file}`);
    return git(env.working_path, 'rev-parse', 'HEAD');
  };
  /** Two commits on the branch, squashed into one on `base`. Answers with the branch's commits. */
  async function squashOnto(base: string): Promise<string[]> {
    const commits = [await commitFile('one'), await commitFile('two')];
    await git(repo, 'checkout', '-q', '-B', base, 'main');
    await git(repo, 'merge', '-q', '--squash', env.branch_name);
    await git(repo, 'commit', '-qm', 'squashed');
    await git(repo, 'push', '-q', 'upstream', base);
    await git(repo, 'checkout', '-q', 'main');
    return commits;
  }
  const recordBase = async (base: string): Promise<void> => {
    await db.query('UPDATE remote_agent_isolation_environments SET metadata = $1 WHERE id = $2', [
      JSON.stringify({ ...env.metadata, [WORKTREE_BASE_BRANCH]: base }),
      env.id,
    ]);
  };
  const storeProjectBase = async (base: string): Promise<void> => {
    await db.query('UPDATE remote_agent_codebases SET default_branch = $1 WHERE id = $2', [
      base,
      codebaseId,
    ]);
  };
  const pullRequests = (ended: { state: 'merged'; headSha: string }[], unknown = false): void =>
    forgeAnswers({ state: 'none_open', ended, commits: { kind: 'answered', unknown } });
  async function expectCompleted(proof: string): Promise<void> {
    const outcome = await completeBranch({ branch: env.branch_name });
    expect(outcome).toMatchObject({ ok: true, result: { branchDeleted: true } });
    if (outcome.ok) expect(outcome.result.notes[0]).toContain(proof);
    expect(existsSync(env.working_path)).toBe(false);
  }
  /** The refusal's message, once it is shown that nothing was removed. */
  async function refusal(): Promise<string> {
    const outcome = await completeBranch({ branch: env.branch_name });
    if (outcome.ok) throw new Error('Expected completion to be blocked');
    expect(outcome.refusal.code).toBe('completion_blocked');
    expect(existsSync(env.working_path)).toBe(true);
    expect(await branchExists(env.branch_name)).toBe(true);
    return outcome.refusal.message;
  }
  beforeEach(() => remoteGit('symbolic-ref', 'HEAD', 'refs/heads/main'));

  test.each([
    { base: 'main', pushed: true },
    { base: 'main', pushed: false },
    { base: 'release', pushed: true },
  ])('its pull request proves it: $base, branch on the remote $pushed', async one => {
    const [, head = ''] = await squashOnto(one.base);
    if (one.pushed) await git(env.working_path, 'push', '-q', 'upstream', 'HEAD');
    pullRequests([{ state: 'merged', headSha: head }]);
    await expectCompleted('pull request');
  });

  test('one more commit, not in the pull request, is refused and named', async () => {
    const landed = await squashOnto('main');
    await git(env.working_path, 'push', '-q', 'upstream', 'HEAD');
    const extra = await commitFile('three');
    pullRequests([{ state: 'merged', headSha: landed[1] ?? '' }], true);
    const message = await refusal();
    expect(message).toContain(extra.slice(0, 7));
    for (const commit of landed) expect(message).not.toContain(commit.slice(0, 7));
  });

  test('without a pull request, its content on the recorded base proves it', async () => {
    await squashOnto('release');
    await recordBase('release');
    pullRequests([]);
    await expectCompleted('upstream/release');
  });

  /** As `git clone --single-branch`: a plain fetch refreshes no other branch. */
  const fetchOnlyMain = () =>
    git(repo, 'config', 'remote.upstream.fetch', '+refs/heads/main:refs/remotes/upstream/main');

  test('a base the clone does not fetch proves work that landed on it from elsewhere', async () => {
    await fetchOnlyMain();
    await commitFile('one');
    await commitFile('two');
    await git(env.working_path, 'push', '-q', 'upstream', 'HEAD:feature');
    const elsewhere = join(root, 'elsewhere');
    await git(root, 'clone', '-q', join(root, 'remote.git'), elsewhere);
    await git(elsewhere, 'checkout', '-q', '-b', 'release');
    await git(elsewhere, 'merge', '-q', '--squash', 'origin/feature');
    await git(elsewhere, '-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-qm', 'squashed');
    await git(elsewhere, 'push', '-q', 'origin', 'release', ':feature');
    await recordBase('release');
    pullRequests([]);
    await expectCompleted('upstream/release');
  });

  test('a base rewritten on the remote without the work proves nothing', async () => {
    await squashOnto('release');
    await recordBase('release');
    await fetchOnlyMain();
    await remoteGit('update-ref', 'refs/heads/release', 'refs/heads/main');
    // The tracking ref still has the work.
    expect(await git(repo, 'rev-parse', 'upstream/release')).toBe(
      await git(repo, 'rev-parse', 'release')
    );
    pullRequests([]);
    expect(await refusal()).toContain('upstream/release');
  });

  test.each(['recorded', 'project'])(
    'a %s base that is gone from the remote proves nothing',
    async named => {
      await squashOnto('release');
      await (named === 'recorded' ? recordBase('release') : storeProjectBase('release'));
      await remoteGit('update-ref', '-d', 'refs/heads/release');
      pullRequests([]);
      const message = await refusal();
      expect(message).toContain('upstream/release was not compared');
      if (named === 'project') expect(message).toContain('archon project set');
    }
  );

  test.each(['main', 'the recorded base'])(
    'a project base that does not exist does not stop work that is on %s',
    async place => {
      if (place === 'main') {
        await commitFile('one');
        await git(env.working_path, 'push', '-q', 'upstream', 'HEAD:main');
      } else {
        await squashOnto('release');
        await recordBase('release');
      }
      await storeProjectBase('develop');
      pullRequests([]);
      expect(await completeBranch({ branch: env.branch_name })).toMatchObject({ ok: true });
    }
  );

  test('a host no forge plugin serves: the refusal says pull requests were not checked', async () => {
    await commitFile('one');
    forgeAnswers({ state: 'no_forge' });
    const message = await refusal();
    expect(message).toContain('pull requests were not checked');
    expect(message).not.toContain('merged pull request');
  });

  test('with no remote, its content on the local recorded base proves it', async () => {
    await squashOnto('release');
    await recordBase('release');
    await git(repo, 'remote', 'remove', 'upstream');
    await expectCompleted('refs/heads/release');
  });
});
