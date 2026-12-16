// @archon-test-isolated
import { test, mock, expect, beforeEach, afterAll } from 'bun:test';
import { mkdtemp, mkdir, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerBuiltinProviders, registerCommunityProviders } from '@archon/providers/in-process';
import { setPlatformPolicies } from '../platforms/registry';
import { getWorktreeBase, toRepoPath } from '@archon/git';
import { removeTempTree } from '@archon/paths/test-utils';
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

afterAll(async () => {
  await db.close();
  await removeTempTree(root);
});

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

for (const invalid of ['malformed', 'unreadable'] as const) {
  test(`rename refuses ${invalid} config on the checkout`, async () => {
    const codebases = await import('./codebases');
    const current = join(root, invalid, 'old', 'db');
    await mkdir(current, { recursive: true });
    await mkdir(join(current, '.archon'));
    const configPath = join(current, '.archon', 'config.yaml');
    if (invalid === 'malformed') await writeFile(configPath, 'worktree: [');
    else await mkdir(configPath);
    const project = await codebases.createCodebase({
      name: `${invalid} current`,
      default_cwd: current,
    });
    await expect(codebases.renameCodebase(project.id, '_local/db')).rejects.toThrow();
    expect((await codebases.getCodebase(project.id))?.name).toBe(project.name);
  });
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
