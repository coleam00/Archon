// @archon-test-isolated
import { unusedOperatorDeps } from '../test/operator-deps';
import { test, mock, expect, beforeEach, afterAll } from 'bun:test';
import { mkdtemp, mkdir, realpath, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { execFileSync } from 'node:child_process';
import { WorktreeProvider } from '@archon/isolation';
import { registerBuiltinProviders, registerCommunityProviders } from '@archon/providers/in-process';
import { setPlatformPolicies } from '../platforms/registry';
import { getProjectStoragePaths, resolveProjectStorageKey } from '@archon/paths';
import { canonicalPath } from '@archon/paths/canonical-path';
import { getWorktreeBase, toRepoPath } from '@archon/git';
import { removeTempTree } from '@archon/paths/test-utils';
import { createMockPlatform } from '../test/mocks/platform';
import { quoteCommandArg } from '../utils/command-args';
import { SqliteAdapter, sqliteDialect } from './adapters/sqlite';
import { verifyCodebasePathContract } from '../test/codebase-path-contract';

// Conversations need a configured default provider; isolate the home that supplies it.
const root = await realpath(await mkdtemp(join(tmpdir(), 'archon-codebase-paths-')));
const archonHome = join(root, 'home');
process.env.ARCHON_HOME = archonHome;
await mkdir(archonHome);
await writeFile(join(archonHome, 'config.yaml'), 'defaultAssistant: claude\n');

setPlatformPolicies([{ id: 'cli', workspaceRetention: 'age-based' }]);
registerBuiltinProviders();
registerCommunityProviders();

const db = new SqliteAdapter(':memory:');
mock.module('./connection', () => ({
  pool: db,
  getDatabase: () => db,
  getDialect: () => sqliteDialect,
  getDatabaseType: () => 'sqlite',
  getSqliteDbPath: () => join(archonHome, 'archon.db'),
  closeDatabase: async () => undefined,
}));

beforeEach(async () => {
  const codebases = await import('./codebases');
  // A test's worktree registrations are rows only; retire them so its project can go.
  await db.query("UPDATE remote_agent_isolation_environments SET status = 'destroyed'", []);
  for (const { id } of await codebases.listCodebaseRegistrations())
    await codebases.deleteCodebase(id);
});

test('SQLite rejects legacy paths, and an absolute path repoints a legacy row', async () => {
  await verifyCodebasePathContract(db);
});

test('/update-project repairs a legacy repository row from a subdirectory to its root and keeps its storage', async () => {
  await verifyCodebasePathContract(db);
  const codebases = await import('./codebases');
  const conversations = await import('./conversations');
  const { handleMessage } = await import('../orchestrator/orchestrator-agent');
  const { resolveProjectPaths } = await import('@archon/workflows/run-paths');
  const project = (await codebases.listCodebases()).find(row => row.name === 'Client "Ops"');
  if (!project) throw new Error('Missing contract project');
  const conversation = await conversations.getOrCreateConversation('mock', 'subdir-repair');
  await conversations.updateConversation(conversation.id, { codebase_id: project.id });
  // A repository root named like the legacy path, so the repair keeps its storage.
  const repoPath = await canonicalPath(join(root, 'subdir-repair', 'db'));
  await mkdir(join(repoPath, 'pkg'), { recursive: true });
  execFileSync('git', ['-C', repoPath, 'init', '-q']);
  await db.query('UPDATE remote_agent_codebases SET kind = $1, default_cwd = $2 WHERE id = $3', [
    'repo',
    'projects/db',
    project.id,
  ]);
  const legacy = { ...project, kind: 'repo' as const, default_cwd: 'projects/db' };
  const storage = getProjectStoragePaths(resolveProjectStorageKey(legacy, legacy.default_cwd));
  await mkdir(storage.stateRoot, { recursive: true });
  await writeFile(join(storage.stateRoot, 'saved.txt'), 'kept');
  const platform = createMockPlatform();
  await handleMessage(
    platform,
    'subdir-repair',
    `/update-project ${quoteCommandArg(project.name)} ${quoteCommandArg(join(repoPath, 'pkg'))}`,
    { operatorDeps: unusedOperatorDeps, actor: { kind: 'operator' } }
  );
  expect(platform.sendMessage.mock.calls[0]?.[1]).toContain('repaired.');
  expect(await codebases.listCodebaseRegistrations()).toEqual([
    { id: project.id, name: project.name, kind: 'repo', stored_default_cwd: repoPath },
  ]);
  const nextRun = await resolveProjectPaths(
    { store: { getCodebase: codebases.getCodebase } },
    repoPath,
    'next-subdir',
    project.id
  );
  expect(nextRun.stateDir).toBe(storage.stateRoot);
  expect(await readFile(join(nextRun.stateDir, 'saved.txt'), 'utf8')).toBe('kept');
});

test('/update-project repair refuses a checkout another project already holds', async () => {
  await verifyCodebasePathContract(db);
  const codebases = await import('./codebases');
  const { handleMessage } = await import('../orchestrator/orchestrator-agent');
  const project = (await codebases.listCodebases()).find(row => row.name === 'Client "Ops"');
  if (!project) throw new Error('Missing contract project');
  const repoPath = await canonicalPath(join(root, 'held-repair', 'db'));
  await mkdir(join(repoPath, 'pkg'), { recursive: true });
  execFileSync('git', ['-C', repoPath, 'init', '-q']);
  const holder = await codebases.createCodebase({
    name: 'holder',
    default_cwd: repoPath,
    kind: 'folder',
  });
  await db.query('UPDATE remote_agent_codebases SET kind = $1, default_cwd = $2 WHERE id = $3', [
    'repo',
    'projects/db',
    project.id,
  ]);
  const before = await codebases.listCodebaseRegistrations();
  const platform = createMockPlatform();
  await handleMessage(
    platform,
    'held-repair',
    `/update-project ${quoteCommandArg(project.name)} ${quoteCommandArg(join(repoPath, 'pkg'))}`,
    { operatorDeps: unusedOperatorDeps, actor: { kind: 'operator' } }
  );
  expect(platform.sendMessage.mock.calls[0]?.[1]).toContain(`"${holder.name}"`);
  expect(await codebases.listCodebaseRegistrations()).toEqual(before);
});

afterAll(async () => {
  await db.close();
  await removeTempTree(root);
});

for (const configured of ['both', 'current', 'replacement', 'unchanged'] as const) {
  test(`legacy repair respects repo-local configuration on ${configured} paths`, async () => {
    const codebases = await import('./codebases');
    const { handleMessage } = await import('../orchestrator/orchestrator-agent');
    const provider = new WorktreeProvider();
    const platform = createMockPlatform();
    const currentPath = join(root, configured, 'old', 'db');
    const replacementPath =
      configured === 'unchanged' ? currentPath : join(root, configured, 'new', 'db');
    for (const path of new Set([currentPath, replacementPath])) {
      await mkdir(path, { recursive: true });
      const init = Bun.spawn(['git', '-C', path, 'init'], { stdout: 'ignore', stderr: 'pipe' });
      expect(await init.exited).toBe(0);
    }
    const currentConfig = configured === 'replacement' ? undefined : { path: '.worktrees' };
    const replacementConfig = configured === 'current' ? undefined : { path: '.worktrees' };
    for (const [path, config] of [
      [currentPath, currentConfig],
      [replacementPath, replacementConfig],
    ] as const) {
      if (!config) continue;
      await mkdir(join(path, '.archon'));
      await writeFile(join(path, '.archon', 'config.yaml'), 'worktree:\n  path: .worktrees\n');
      if (configured === 'unchanged') break;
    }
    const project = await codebases.createCodebase({
      name: `configured ${configured}`,
      kind: 'repo',
      default_cwd: currentPath,
    });
    const storedPath = relative(process.cwd(), currentPath);
    const request = {
      codebaseId: project.id,
      codebaseName: project.name,
      canonicalRepoPath: toRepoPath(currentPath),
      workflowType: 'task' as const,
      identifier: 'live',
    };
    const currentWorktree = provider.getWorktreePath(request, 'live', currentConfig);
    const replacementWorktree = provider.getWorktreePath(
      { ...request, canonicalRepoPath: toRepoPath(replacementPath) },
      'live',
      replacementConfig
    );
    expect(
      getProjectStoragePaths(resolveProjectStorageKey({ ...project, kind: 'repo' }, storedPath))
        .root
    ).toBe(
      getProjectStoragePaths(
        resolveProjectStorageKey({ ...project, kind: 'repo' }, replacementPath)
      ).root
    );
    if (configured === 'unchanged') expect(replacementWorktree).toBe(currentWorktree);
    else expect(replacementWorktree).not.toBe(currentWorktree);
    if (configured === 'both') {
      await gitAt(currentPath, 'commit', '--allow-empty', '-m', 'initial');
      await gitAt(currentPath, 'worktree', 'add', '-b', 'live', currentWorktree);
      await writeFile(join(currentWorktree, 'uncommitted.txt'), configured);
    }
    await db.query('UPDATE remote_agent_codebases SET kind = $1, default_cwd = $2 WHERE id = $3', [
      'repo',
      storedPath,
      project.id,
    ]);
    platform.sendMessage.mockClear();
    await handleMessage(
      platform,
      `configured-${configured}`,
      `/update-project ${quoteCommandArg(project.name)} ${quoteCommandArg(replacementPath)}`,
      { operatorDeps: unusedOperatorDeps, actor: { kind: 'operator' } }
    );
    expect(platform.sendMessage.mock.calls[0]?.[1]).toContain(
      configured === 'unchanged' ? 'repaired.' : 'would move its Archon storage'
    );
    expect(
      (await codebases.listCodebaseRegistrations()).filter(row => row.id === project.id)
    ).toEqual([
      {
        id: project.id,
        name: project.name,
        kind: 'repo',
        stored_default_cwd: configured === 'unchanged' ? replacementPath : storedPath,
      },
    ]);
    if (configured === 'both') {
      expect(await readFile(join(currentWorktree, 'uncommitted.txt'), 'utf8')).toBe(configured);
    }
  });
}

test('rename checks the configured worktree location instead of the unused default', async () => {
  const codebases = await import('./codebases');
  const repoPath = join(archonHome, 'workspaces', 'configured', 'rename', 'db');
  await mkdir(join(repoPath, '.archon'), { recursive: true });
  await writeFile(join(repoPath, '.archon', 'config.yaml'), 'worktree:\n  path: .worktrees\n');
  const project = await codebases.createCodebase({
    name: 'configured rename',
    default_cwd: repoPath,
  });
  const newName = '_local/db';
  expect(getWorktreeBase(toRepoPath(repoPath), project.name).base).not.toBe(
    getWorktreeBase(toRepoPath(repoPath), newName).base
  );
  const renamed = await codebases.renameCodebase(project.id, newName);
  expect(renamed.id).toBe(project.id);
  expect(renamed.name).toBe(newName);
  expect(renamed.default_cwd).toBe(repoPath);
});

async function gitAt(path: string, ...args: string[]): Promise<void> {
  const child = Bun.spawn(
    [
      'git',
      '-C',
      path,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    {
      stdout: 'ignore',
      stderr: 'pipe',
    }
  );
  const stderr = await new Response(child.stderr).text();
  expect(await child.exited, stderr).toBe(0);
}

async function linkedCheckout(primary: string, linked: string): Promise<void> {
  await mkdir(primary, { recursive: true });
  await gitAt(primary, 'init');
  await gitAt(primary, 'commit', '--allow-empty', '-m', 'initial');
  await gitAt(primary, 'worktree', 'add', '-b', 'linked', linked);
}

test('rename preserves the primary checkout worktree base as well as the registered base', async () => {
  const codebases = await import('./codebases');
  const primary = join(root, 'linked-rename', 'primary');
  const linked = join(root, 'linked-rename', 'source');
  await linkedCheckout(primary, linked);
  await mkdir(join(linked, '.archon'));
  await writeFile(join(linked, '.archon', 'config.yaml'), 'worktree:\n  path: .worktrees\n');
  const project = await codebases.createCodebase({ name: 'primary', default_cwd: linked });
  const nextName = '_local/source';
  expect(getWorktreeBase(toRepoPath(primary), project.name).base).not.toBe(
    getWorktreeBase(toRepoPath(primary), nextName).base
  );
  await expect(codebases.renameCodebase(project.id, nextName)).rejects.toThrow('would move');
  expect((await codebases.getCodebase(project.id))?.name).toBe(project.name);
});

test('legacy repair preserves worktrees anchored to each primary checkout', async () => {
  const codebases = await import('./codebases');
  const { handleMessage } = await import('../orchestrator/orchestrator-agent');
  const current = join(root, 'linked-repair', 'old', 'db');
  const replacement = join(root, 'linked-repair', 'new', 'db');
  for (const linked of [current, replacement]) {
    const primary = join(linked, '..', 'primary');
    await linkedCheckout(primary, linked);
    await mkdir(join(primary, '.archon'));
    await writeFile(join(primary, '.archon', 'config.yaml'), 'worktree:\n  path: .worktrees\n');
  }
  const project = await codebases.createCodebase({ name: 'linked repair', default_cwd: current });
  const stored = relative(process.cwd(), current);
  await db.query('UPDATE remote_agent_codebases SET default_cwd = $1 WHERE id = $2', [
    stored,
    project.id,
  ]);
  const platform = createMockPlatform();
  await handleMessage(
    platform,
    'linked-repair',
    `/update-project ${quoteCommandArg(project.name)} ${quoteCommandArg(replacement)}`,
    { operatorDeps: unusedOperatorDeps, actor: { kind: 'operator' } }
  );
  expect(platform.sendMessage.mock.calls[0]?.[1]).toContain('would move its Archon storage');
  expect(
    (await codebases.listCodebaseRegistrations()).find(row => row.id === project.id)
      ?.stored_default_cwd
  ).toBe(stored);
});

test('legacy repair refuses malformed config on a linked checkout primary before writing', async () => {
  const codebases = await import('./codebases');
  const primary = join(root, 'linked-invalid-config', 'primary');
  const linked = join(root, 'linked-invalid-config', 'db');
  await linkedCheckout(primary, linked);
  await mkdir(join(primary, '.archon'));
  await writeFile(join(primary, '.archon', 'config.yaml'), 'worktree: [');
  const project = await codebases.createCodebase({
    name: 'linked invalid config',
    default_cwd: linked,
  });
  const stored = relative(process.cwd(), linked);
  await db.query('UPDATE remote_agent_codebases SET default_cwd = $1 WHERE id = $2', [
    stored,
    project.id,
  ]);
  await expect(
    codebases.repairCodebaseRegistration(project.id, { default_cwd: linked, kind: 'repo' })
  ).rejects.toThrow();
  expect(
    (await codebases.listCodebaseRegistrations()).find(row => row.id === project.id)
      ?.stored_default_cwd
  ).toBe(stored);
});

for (const invalid of ['malformed', 'unreadable'] as const) {
  for (const side of ['current', 'replacement'] as const) {
    test(`repair refuses ${invalid} config on ${side} checkout`, async () => {
      const codebases = await import('./codebases');
      const current = join(root, invalid, side, 'old', 'db');
      const replacement = join(root, invalid, side, 'new', 'db');
      for (const path of [current, replacement]) await mkdir(path, { recursive: true });
      const badPath = side === 'current' ? current : replacement;
      await mkdir(join(badPath, '.archon'));
      const configPath = join(badPath, '.archon', 'config.yaml');
      if (invalid === 'malformed') await writeFile(configPath, 'worktree: [');
      else await mkdir(configPath);
      const project = await codebases.createCodebase({
        name: `${invalid} ${side}`,
        default_cwd: current,
      });
      await expect(
        codebases.repairCodebaseRegistration(project.id, {
          default_cwd: replacement,
          kind: 'repo',
        })
      ).rejects.toThrow();
      expect((await codebases.getCodebase(project.id))?.default_cwd).toBe(current);
      if (side === 'current') {
        await expect(codebases.renameCodebase(project.id, '_local/db')).rejects.toThrow();
        expect((await codebases.getCodebase(project.id))?.name).toBe(project.name);
      }
    });
  }
}

test('rename retains the linked checkout anchor for a separate Git directory', async () => {
  const codebases = await import('./codebases');
  const { CanonicalRepoPathUnavailableError, getCanonicalRepoPath } = await import('@archon/git');
  const primary = join(root, 'separate', 'primary');
  const linked = join(root, 'separate', 'separate-db');
  await mkdir(primary, { recursive: true });
  await gitAt(primary, 'init', '--separate-git-dir', join(root, 'separate', 'metadata'));
  await gitAt(primary, 'commit', '--allow-empty', '-m', 'initial');
  await gitAt(primary, 'worktree', 'add', '-b', 'linked', linked);
  await expect(getCanonicalRepoPath(linked)).rejects.toBeInstanceOf(
    CanonicalRepoPathUnavailableError
  );
  await mkdir(join(linked, '.archon'));
  await writeFile(join(linked, '.archon', 'config.yaml'), 'worktree:\n  path: .worktrees\n');
  const project = await codebases.createCodebase({
    name: 'separate directory',
    default_cwd: linked,
  });
  expect((await codebases.renameCodebase(project.id, '_local/separate-db')).id).toBe(project.id);
});
