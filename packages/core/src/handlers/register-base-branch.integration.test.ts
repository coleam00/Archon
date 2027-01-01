// @archon-test-isolated
import { setPlatformPolicies } from '../platforms/registry';
import { afterAll, afterEach, expect, mock, spyOn, test } from 'bun:test';
import * as gitModule from '@archon/git';
import { Database } from 'bun:sqlite';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { WorktreeProvider } from '@archon/isolation';
import { getDefaultBranch, syncWorkspace, toRepoPath, toBranchName } from '@archon/git';
import { SqliteAdapter, sqliteDialect } from '../db/adapters/sqlite';
// Worktree creation waits up to a second for the clock to pass before refreshing the index,
// a speedup for later `git status` calls that changes nothing these tests observe.
spyOn(gitModule, 'refreshWorktreeIndex').mockResolvedValue(undefined);

const root = await realpath(await mkdtemp(join(tmpdir(), 'archon-base-branch-')));
const dbPath = join(root, 'upgrade.sqlite');
const vintage = new Database(dbPath);
vintage.exec(
  await readFile(join(import.meta.dir, '../db/fixtures/sqlite-vintages/v0.11.0.sql'), 'utf8')
);
for (const [id, branch] of [
  ['legacy-explicit', 'release'],
  ['legacy-null', null],
] as const) {
  const checkout = join(root, id);
  await mkdir(checkout);
  execFileSync('git', ['-C', checkout, 'init', '-q']);
  vintage.run(
    'INSERT INTO remote_agent_codebases (id, name, default_cwd, default_branch) VALUES (?, ?, ?, ?)',
    [id, id, checkout, branch]
  );
}
vintage.close();
const db = new SqliteAdapter(dbPath);
setPlatformPolicies([]);
mock.module('../db/connection', () => ({
  pool: db,
  getDatabase: () => db,
  getDialect: () => sqliteDialect,
  getDatabaseType: () => 'sqlite',
}));
const { registerRepository, registerFolder, inspectProjectBaseBranch } = await import(
  './sql-registration'
);
const { getCodebase, updateCodebase, listCodebaseClaims } = await import('../db/codebases');
// This test hosts a workflow run, so it registers providers the way CLI and server do.
registerBuiltinProviders();
const originalHome = process.env.ARCHON_HOME;
const originalGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
process.env.GIT_CONFIG_GLOBAL = join(root, '.gitconfig');
afterEach(() => {
  if (originalHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalHome;
});
afterAll(async () => {
  if (originalGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = originalGlobalConfig;
  await db.close();
  await removeTempTree(root);
});

function git(path: string, ...args: string[]): string {
  return execFileSync('git', ['-C', path, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}
async function fixture(name: string): Promise<{ remote: string; local: string }> {
  const remote = join(root, `${name}.git`);
  const local = join(root, name);
  execFileSync('git', ['init', '--bare', '-q', '--initial-branch=dev', remote]);
  execFileSync('git', ['clone', '-q', remote, local]);
  git(local, 'commit', '--allow-empty', '-qm', 'dev');
  git(local, 'push', '-q', 'origin', 'dev');
  git(local, 'checkout', '-qb', 'release');
  git(local, 'commit', '--allow-empty', '-qm', 'release');
  git(local, 'push', '-q', 'origin', 'release');
  git(local, 'remote', 'set-head', 'origin', '-a');
  git(local, 'checkout', '-qb', 'private-feature');
  process.env.ARCHON_HOME = join(root, name, '.archon-home');
  // Conversations need a configured default provider.
  await mkdir(process.env.ARCHON_HOME);
  await writeFile(join(process.env.ARCHON_HOME, 'config.yaml'), 'defaultAssistant: claude\n');
  return { remote, local };
}
async function worktree(local: string, id: string, identifier: string): Promise<string> {
  const codebase = await getCodebase(id);
  if (!codebase) throw new Error('fixture codebase missing');
  const env = await new WorktreeProvider().create({
    codebaseId: id,
    project: codebase,
    canonicalRepoPath: toRepoPath(local),
    workflowType: 'task',
    identifier,
    baseBranch: codebase.default_branch ? toBranchName(codebase.default_branch) : undefined,
  });
  return env.workingPath;
}

test('feature checkout stores null; worktrees follow a renamed advertised default despite stale origin/HEAD', async () => {
  const { remote, local } = await fixture('follow');
  const before = await listCodebaseClaims();
  expect(await inspectProjectBaseBranch({ path: local })).toEqual({
    kind: 'repo',
    defaultBranch: 'dev',
    reason: null,
  });
  expect(await listCodebaseClaims()).toEqual(before);
  const result = await registerRepository(local);
  expect(result.defaultBranch).toBeNull();
  expect((await getCodebase(result.codebaseId))?.default_branch).toBeNull();
  const first = await worktree(local, result.codebaseId, 'first');
  expect(git(first, 'rev-parse', 'HEAD')).toBe(git(local, 'rev-parse', 'origin/dev'));
  git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/release');
  expect(git(local, 'symbolic-ref', 'refs/remotes/origin/HEAD')).toBe('refs/remotes/origin/dev');
  const second = await worktree(local, result.codebaseId, 'second');
  expect(git(second, 'rev-parse', 'HEAD')).toBe(git(local, 'rev-parse', 'origin/release'));
  expect(await getDefaultBranch(toRepoPath(local))).toBe(toBranchName('release'));
  expect((await registerRepository(local)).defaultBranch).toBeNull();
}, 30000);

test('explicit branch is stored and used, preserved on re-registration, and unknown choices share the engine error', async () => {
  const { remote, local } = await fixture('pinned');
  const result = await registerRepository(local, { baseBranch: 'dev' });
  git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/release');
  const path = await worktree(local, result.codebaseId, 'pinned');
  expect(git(path, 'rev-parse', 'HEAD')).toBe(git(local, 'rev-parse', 'origin/dev'));
  expect((await registerRepository(local)).defaultBranch).toBe('dev');
  await expect(registerRepository(local, { baseBranch: 'release' })).rejects.toThrow(
    'initial registration'
  );
  const other = await fixture('unknown');
  let registrationMessage = '';
  try {
    await registerRepository(other.local, { baseBranch: 'unknown' });
  } catch (error) {
    registrationMessage = (error as Error).message;
  }
  expect(registrationMessage).toContain("Base branch 'unknown' not found on remote 'origin'");
  await expect(syncWorkspace(toRepoPath(other.local), toBranchName('unknown'))).rejects.toThrow(
    registrationMessage
  );
}, 30000);

test('offline explicit choice is stored; folders and invalid branch syntax reject choices', async () => {
  const { local } = await fixture('offline');
  git(local, 'remote', 'set-url', 'origin', join(root, 'missing.git'));
  expect((await registerRepository(local, { baseBranch: 'future' })).defaultBranch).toBe('future');
  await expect(registerFolder(root, undefined, { baseBranch: 'dev' })).rejects.toThrow(
    'Folder projects have no base branch'
  );
  const invalid = await fixture('invalid');
  await expect(registerRepository(invalid.local, { baseBranch: 'bad..branch' })).rejects.toThrow(
    'Invalid base branch'
  );
}, 30000);

test('shipped rows retain null and explicit choices after opening the upgraded database and resolve at use', async () => {
  const { local } = await fixture('legacy');
  const legacyExplicit = await getCodebase('legacy-explicit');
  const legacyNull = await getCodebase('legacy-null');
  expect(legacyExplicit?.default_branch).toBe('release');
  expect(legacyNull?.default_branch).toBeNull();
  if (!legacyExplicit || !legacyNull) throw new Error('legacy rows missing');
  await updateCodebase(legacyExplicit, { default_cwd: local });
  await updateCodebase(legacyNull, { default_cwd: local });
  const explicit = await worktree(local, 'legacy-explicit', 'legacy-explicit');
  const automatic = await worktree(local, 'legacy-null', 'legacy-null');
  expect(git(explicit, 'rev-parse', 'HEAD')).toBe(git(local, 'rev-parse', 'origin/release'));
  expect(git(automatic, 'rev-parse', 'HEAD')).toBe(git(local, 'rev-parse', 'origin/dev'));
}, 30000);

test('prefill distinguishes unavailable remote, unknown HEAD, absent or ambiguous remote, and folders', async () => {
  const { local, remote } = await fixture('prefill');
  git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/unknown');
  expect(await inspectProjectBaseBranch({ path: local })).toEqual({
    kind: 'repo',
    defaultBranch: null,
    reason: 'unknown_head',
  });
  git(local, 'remote', 'set-url', 'origin', join(root, 'unavailable.git'));
  expect(await inspectProjectBaseBranch({ path: local })).toEqual({
    kind: 'repo',
    defaultBranch: null,
    reason: 'remote_unavailable',
  });
  git(local, 'remote', 'remove', 'origin');
  expect(await inspectProjectBaseBranch({ path: local })).toEqual({
    kind: 'repo',
    defaultBranch: null,
    reason: 'no_remote',
  });
  git(local, 'remote', 'add', 'upstream', remote);
  git(local, 'remote', 'add', 'other', remote);
  expect(await inspectProjectBaseBranch({ path: local })).toEqual({
    kind: 'repo',
    defaultBranch: null,
    reason: 'ambiguous_remote',
  });
  expect(await inspectProjectBaseBranch({ url: local })).toEqual({
    kind: 'repo',
    defaultBranch: null,
    reason: 'ambiguous_remote',
  });
  await mkdir(join(local, '.archon'));
  await writeFile(join(local, '.archon', 'config.yaml'), 'worktree:\n  remote: " upstream "\n');
  expect(await inspectProjectBaseBranch({ path: local })).toEqual({
    kind: 'repo',
    defaultBranch: null,
    reason: 'unknown_head',
  });
  const subdirectory = join(local, 'subdirectory');
  await mkdir(subdirectory);
  expect(await inspectProjectBaseBranch({ path: subdirectory })).toEqual({
    kind: 'repo',
    defaultBranch: null,
    reason: 'ambiguous_remote',
  });
  // A local clone source in `url` previews the directory it clones; a local path
  // to register previews its repository root, as registration does.
  expect(await inspectProjectBaseBranch({ url: subdirectory })).toEqual({
    kind: 'repo',
    defaultBranch: null,
    reason: 'ambiguous_remote',
  });
  const { inspectLocalProject } = await import('./register-local-project');
  expect(await inspectLocalProject(await import('../db/codebases'), subdirectory)).toEqual({
    kind: 'repo',
    defaultBranch: null,
    reason: 'unknown_head',
  });
  await expect(registerRepository(local, { baseBranch: 'absent' })).rejects.toThrow(
    "Base branch 'absent' not found on remote 'upstream'"
  );
  expect(await inspectProjectBaseBranch({ path: root })).toEqual({ kind: 'folder' });
  await expect(inspectProjectBaseBranch({ path: join(root, 'missing') })).rejects.toThrow(
    'Failed to find repo root'
  );
}, 30000);

test('configured upstream controls the worktree commit, dispatch metadata and BASE_BRANCH', async () => {
  const { local, remote } = await fixture('configured-remote');
  const upstream = join(root, 'upstream.git');
  execFileSync('git', ['clone', '--bare', '-q', remote, upstream]);
  git(upstream, 'symbolic-ref', 'HEAD', 'refs/heads/release');
  git(local, 'remote', 'add', 'upstream', upstream);
  git(local, 'checkout', 'release');
  await mkdir(join(local, '.archon'));
  const config = 'worktree:\n  remote: " upstream "\n';
  await writeFile(join(local, '.archon', 'config.yaml'), config);
  git(local, 'add', '.archon/config.yaml');
  git(local, 'commit', '-qm', 'select upstream');
  git(local, 'push', '-q', 'upstream', 'release');
  git(local, 'checkout', 'private-feature');
  await mkdir(join(local, '.archon'), { recursive: true });
  await writeFile(join(local, '.archon', 'config.yaml'), config);
  const project = await registerRepository(local);
  const provider = new WorktreeProvider(async () => ({ remote: 'upstream' }));
  const env = await provider.create({
    codebaseId: project.codebaseId,
    project: { name: project.name, storage_key: null, repository_url: null },
    canonicalRepoPath: toRepoPath(local),
    workflowType: 'task',
    identifier: 'upstream-dispatch',
  });
  expect(git(env.workingPath, 'rev-parse', 'HEAD')).toBe(
    git(local, 'rev-parse', 'upstream/release')
  );
  expect(git(env.workingPath, 'rev-parse', 'HEAD')).not.toBe(git(local, 'rev-parse', 'origin/dev'));
  const { createWorkflowDeps } = await import('../workflows/store-adapter');
  const { getOrCreateConversation } = await import('../db/conversations');
  const { getWorkflowRun } = await import('../db/workflows');
  const { executeWorkflow } = await import('@archon/workflows/executor');
  const { resolveWorkflow } = await import('@archon/workflows/graph-plan');
  const { readRunDispatchMetadata } = await import('@archon/workflows/schemas/workflow-run');
  const conversation = await getOrCreateConversation(
    'cli',
    'upstream-dispatch',
    project.codebaseId
  );
  const output = join(env.workingPath, 'base-branch.txt');
  const result = await executeWorkflow(
    createWorkflowDeps(),
    { sendMessage: async () => {}, getPlatformType: () => 'cli', getStreamingMode: () => 'batch' },
    'upstream-dispatch',
    env.workingPath,
    resolveWorkflow({
      name: 'branch-proof',
      description: 'Prove selected remote branch',
      nodes: [
        {
          id: 'base',
          kind: 'exec',
          runtime: 'sh',
          script: 'printf "%s" "$BASE_BRANCH" > base-branch.txt',
        },
      ],
    }),
    'prove the configured remote',
    { conversationId: conversation.id },
    { codebaseId: project.codebaseId }
  );
  expect(result.success).toBe(true);
  expect(await readFile(output, 'utf8')).toBe('release');
  if (!result.workflowRunId) throw new Error('run missing');
  const run = await getWorkflowRun(result.workflowRunId);
  expect(readRunDispatchMetadata(run?.metadata)?.base_branch).toBe('release');
}, 30000);

test('the exported inspection seam rejects an ambiguous source before inspecting either', async () => {
  const ambiguous = { url: 'https://example.com/repo', path: root };
  // @ts-expect-error Both sources violate the exported exclusive source contract.
  await expect(inspectProjectBaseBranch(ambiguous)).rejects.toThrow('Provide either');
});

test('a repo owned by another user registers as a repo; a plain directory gets no trust', async () => {
  const { registerLocalProject } = await import('./register-local-project');
  const codebases = await import('../db/codebases');
  const checkout = join(root, 'foreign-owned');
  const plain = join(root, 'foreign-plain');
  await mkdir(checkout);
  await mkdir(plain);
  git(checkout, 'init', '-q');
  git(checkout, 'commit', '--allow-empty', '-qm', 'init');
  const grants = (): string => {
    try {
      return git(root, 'config', '--global', '--get-all', 'safe.directory');
    } catch {
      return '';
    }
  };
  process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = '1';
  // CI runner images trust every path in the system config (safe.directory = *).
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  // Earlier tests' worktrees already granted safe.directory entries in the shared global config on Windows.
  const sharedGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = join(root, 'foreign-owned.gitconfig');
  try {
    // The one registration operation every surface calls.
    const registered = await registerLocalProject(codebases, { path: checkout });
    if (registered.status !== 'registered') throw new Error('Expected a registration');
    expect((await getCodebase(registered.result.codebaseId))?.kind).toBe('repo');
    expect(await registerLocalProject(codebases, { path: plain })).toMatchObject({
      status: 'not_a_repository',
    });
    expect(grants().split('\n')).toEqual([checkout]);
  } finally {
    delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
    delete process.env.GIT_CONFIG_NOSYSTEM;
    process.env.GIT_CONFIG_GLOBAL = sharedGlobalConfig;
  }
});
