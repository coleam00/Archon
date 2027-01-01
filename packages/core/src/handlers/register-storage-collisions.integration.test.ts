// @archon-test-isolated
/**
 * Integration test: two folders never share one project storage folder (#1192).
 * Uses a REAL bun:sqlite database, real git checkouts and the real path helpers,
 * because the collision lives in how the stored row maps to a storage root.
 *
 * Runs in its own `bun test` invocation (declared by @archon-test-isolated) — it
 * mock.module's ../db/connection with a real adapter, which conflicts with the
 * fakes other files in this package install.
 */
import { describe, test, expect, mock, afterEach, spyOn } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  access,
  mkdir,
  mkdtemp,
  realpath,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import * as fsPromises from 'node:fs/promises';
import { createFileWorkflowHost } from '../workflows/file-host';
import type { IWorkflowHostStore } from '../workflows/host-store';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  setLogSink,
  setLogLevel,
  getLogLevel,
  getFolderProjectRoot,
  getProjectRoot,
  getProjectSourcePath,
  slugifyFolderName,
} from '@archon/paths';

const { SqliteAdapter, sqliteDialect } = await import('../db/adapters/sqlite');
const db = new SqliteAdapter(':memory:');

mock.module('../db/connection', () => ({
  pool: db,
  getDatabase: () => db,
  getDialect: () => sqliteDialect,
  getDatabaseType: () => 'sqlite',
}));

import * as git from '@archon/git';
import {
  cloneRepository,
  registerFolder as registerFolderInStore,
  registerRepository as registerInStore,
} from './clone';

const { registerFolder, registerRepository, ProjectRegistrationError } = await import(
  './sql-registration'
);
const codebases = await import('../db/codebases');
const {
  createCodebase,
  createManagedCodebase,
  findCodebaseByRepoUrl,
  getCodebase,
  listCodebaseClaims,
} = codebases;
const { getProjectStoragePaths, resolveProjectStorageKey } = await import('@archon/paths');
const { removeCheckoutUnlessRegistered } = await import(
  '../services/project-registration-identity'
);
const { deleteProject } = await import('../operations/project-delete');
const { create: createEnvironment } = await import('../db/isolation-environments');
const { getWorktreeBase, toRepoPath } = await import('@archon/git');

const trackTempRoot = trackTempRoots();
const initialArchonHome = process.env.ARCHON_HOME;
const initialLogLevel = getLogLevel();
afterEach(async () => {
  setLogSink(undefined);
  setLogLevel(initialLogLevel);
  if (initialArchonHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = initialArchonHome;
  await db.query('DELETE FROM remote_agent_codebases');
});

/** A fresh ARCHON_HOME and a root for the operator's own checkouts. */
async function makeHome(): Promise<string> {
  const root = trackTempRoot(await realpath(await mkdtemp(join(tmpdir(), 'archon-collide-'))));
  process.env.ARCHON_HOME = join(root, '.archon');
  return root;
}

async function gitCheckout(path: string, remote?: string): Promise<string> {
  await mkdir(path, { recursive: true });
  execFileSync('git', ['-C', path, 'init', '-q']);
  if (remote) execFileSync('git', ['-C', path, 'remote', 'add', 'origin', remote]);
  return path;
}

/** The SQL store, or a file host's store under `root`. */
async function storeFor(backend: 'sql' | 'file', root: string) {
  return backend === 'sql'
    ? codebases
    : (await createFileWorkflowHost(join(root, 'store'))).records.codebases;
}

function commitEmpty(path: string): void {
  execFileSync('git', ['-C', path, 'commit', '--allow-empty', '-qm', 'Initial'], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  });
}

/** Runs `run` with an empty global Git config under `root` and no system config. */
async function withIsolatedGitConfig<T>(root: string, run: () => Promise<T>): Promise<T> {
  const config = join(root, 'gitconfig');
  const previousGlobal = process.env.GIT_CONFIG_GLOBAL;
  const previousNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  await writeFile(config, '');
  process.env.GIT_CONFIG_GLOBAL = config;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  try {
    return await run();
  } finally {
    if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previousGlobal;
    if (previousNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = previousNoSystem;
  }
}

async function storageRoot(codebaseId: string): Promise<string> {
  const codebase = await getCodebase(codebaseId);
  if (!codebase) throw new Error(`codebase ${codebaseId} missing`);
  return getProjectStoragePaths(resolveProjectStorageKey(codebase, codebase.default_cwd)).root;
}

describe('project storage collisions', () => {
  test.each([
    { backend: 'sql', entry: 'url' },
    { backend: 'sql', entry: 'path' },
    { backend: 'file', entry: 'url' },
    { backend: 'file', entry: 'path' },
  ] as const)(
    'saved remote ownership is verified on $entry reuse ($backend)',
    async ({ backend, entry }) => {
      const root = await makeHome();
      const store = await storeFor(backend, root);
      const path = await gitCheckout(join(root, 'api'), 'https://github.com/acme/api.git');
      const saved = await registerInStore(store, path);
      execFileSync('git', [
        '-C',
        path,
        'remote',
        'set-url',
        'origin',
        'https://github.com/foreign/api.git',
      ]);
      await expect(
        entry === 'url'
          ? cloneRepository(store, 'https://github.com/acme/api.git')
          : registerInStore(store, path)
      ).rejects.toThrow('projectMove');
      expect((await store.listCodebaseClaims()).map(row => row.id)).toEqual([saved.codebaseId]);
    }
  );

  test('a saved relative URL cannot prove ownership through a remote name on path reuse', async () => {
    const root = await makeHome();
    const store = codebases;
    const foreignUrl = 'https://foreign.invalid/other/repo.git';
    const path = await gitCheckout(join(root, 'api'), foreignUrl);
    const savedUrl = 'upstream.git';
    execFileSync('git', ['-C', path, 'remote', 'add', savedUrl, foreignUrl]);
    const saved = await store.createCodebase({
      name: 'local-api',
      default_cwd: path,
      repository_url: savedUrl,
    });
    await expect(registerInStore(store, path)).rejects.toThrow('projectMove');
    expect(await store.listCodebaseClaims()).toMatchObject([
      { id: saved.id, default_cwd: path, repository_url: savedUrl },
    ]);
  });

  test('a saved relative URL preserves Git rewrites on URL reuse', async () => {
    const root = await makeHome();
    const store = (await createFileWorkflowHost(join(root, 'store'))).records.codebases;
    const savedUrl = '../upstream.git';
    const path = await gitCheckout(getProjectSourcePath('owner', 'api'), savedUrl);
    const foreignUrl = 'https://foreign.invalid/other/repo.git';
    execFileSync('git', ['-C', path, 'remote', 'add', 'archon-ownership', foreignUrl]);
    const saved = await store.createCodebase({
      name: 'owner/api',
      default_cwd: path,
      repository_url: savedUrl,
    });
    await withIsolatedGitConfig(root, async () => {
      const reuse = () => cloneRepository(store, pathToFileURL(join(path, savedUrl)).href);
      expect(await reuse()).toMatchObject({ codebaseId: saved.id, alreadyExisted: true });
      const destination = 'https://rewrite.invalid/owner/repo.git';
      const rewriteKey = `url.${destination}.insteadOf`;
      execFileSync('git', ['config', '--global', rewriteKey, savedUrl]);
      expect(
        execFileSync('git', ['-C', path, 'remote', 'get-url', 'origin'], {
          encoding: 'utf8',
        }).trim()
      ).toBe(destination);
      expect(await reuse()).toMatchObject({ codebaseId: saved.id, alreadyExisted: true });
      execFileSync('git', ['config', '--global', '--unset', rewriteKey]);
      expect(await reuse()).toMatchObject({ codebaseId: saved.id, alreadyExisted: true });
      execFileSync('git', ['config', '--global', rewriteKey, savedUrl]);
      execFileSync('git', ['-C', path, 'remote', 'set-url', 'origin', foreignUrl]);
      await expect(reuse()).rejects.toThrow('projectMove');
      expect(await store.listCodebaseClaims()).toMatchObject([
        { id: saved.id, default_cwd: path, repository_url: savedUrl },
      ]);
      // The ownership check leaves the operator's remotes as they were.
      expect(
        execFileSync('git', ['-C', path, 'remote'], { encoding: 'utf8' }).trim().split('\n')
      ).toEqual(['archon-ownership', 'origin']);
    });
  });

  test.each([
    { backend: 'sql', scheme: 'https', entry: 'url' },
    { backend: 'sql', scheme: 'file', entry: 'path' },
    { backend: 'file', scheme: 'https', entry: 'path' },
    { backend: 'file', scheme: 'file', entry: 'url' },
  ] as const)(
    '$entry reuse preserves the requested $scheme URL across Git rewrites ($backend)',
    async ({ backend, scheme, entry }) => {
      const root = await makeHome();
      const store = await storeFor(backend, root);
      const upstream = join(root, 'bare upstream.git');
      const requestedUrl =
        scheme === 'https'
          ? 'https://rewrite.invalid/owner/repo.git'
          : pathToFileURL(join(root, 'requested', 'repo.git')).href;
      const destination = pathToFileURL(upstream).href;
      await withIsolatedGitConfig(root, async () => {
        execFileSync('git', ['init', '--bare', '-q', upstream]);
        const rewriteKey = `url.${destination}.insteadOf`;
        execFileSync('git', ['config', '--global', rewriteKey, requestedUrl]);
        const saved = await cloneRepository(store, requestedUrl);
        expect(saved.alreadyExisted).toBe(false);
        const rows = await store.listCodebaseClaims();
        expect(rows).toHaveLength(1);
        const path = rows[0]!.default_cwd;
        expect(
          execFileSync('git', ['-C', path, 'config', '--get', 'remote.origin.url'], {
            encoding: 'utf8',
          }).trim()
        ).toBe(requestedUrl);
        expect(
          execFileSync('git', ['-C', path, 'remote', 'get-url', 'origin'], {
            encoding: 'utf8',
          }).trim()
        ).toBe(destination);
        const reuse = () =>
          entry === 'url' ? cloneRepository(store, requestedUrl) : registerInStore(store, path);
        expect(await reuse()).toMatchObject({ ...saved, alreadyExisted: true });
        if (scheme === 'file') {
          await mkdir(join(root, 'requested', 'repo.git'), { recursive: true });
          expect(await reuse()).toMatchObject({ ...saved, alreadyExisted: true });
        }
        expect(await store.listCodebaseClaims()).toMatchObject([
          { id: saved.codebaseId, default_cwd: path, repository_url: requestedUrl },
        ]);
        execFileSync('git', ['config', '--global', '--unset', rewriteKey]);
        expect(await reuse()).toMatchObject({
          codebaseId: saved.codebaseId,
          alreadyExisted: true,
        });
        execFileSync('git', ['config', '--global', rewriteKey, requestedUrl]);
        execFileSync('git', [
          '-C',
          path,
          'remote',
          'set-url',
          'origin',
          'https://foreign.invalid/other/repo.git',
        ]);
        await expect(reuse()).rejects.toThrow('projectMove');
        expect(await store.listCodebaseClaims()).toMatchObject([
          { id: saved.codebaseId, default_cwd: path, repository_url: requestedUrl },
        ]);
      });
    }
  );

  test.each(['url', 'path'] as const)(
    'a saved checkout whose config selects another remote is still reused on %s reuse',
    async entry => {
      const root = await makeHome();
      const path = await gitCheckout(join(root, 'api'), 'https://github.com/acme/api.git');
      // Registered before worktree.remote selected a different remote for new worktrees.
      const saved = await createCodebase({
        name: 'acme/api',
        default_cwd: path,
        repository_url: 'https://github.com/acme/api.git',
      });
      execFileSync('git', ['-C', path, 'remote', 'add', 'upstream', 'https://github.com/me/api']);
      await mkdir(join(path, '.archon'));
      await writeFile(join(path, '.archon/config.yaml'), 'worktree:\n  remote: upstream\n');

      const reused = await (entry === 'url'
        ? cloneRepository(codebases, 'https://github.com/acme/api')
        : registerRepository(path));

      expect(reused).toMatchObject({ codebaseId: saved.id, alreadyExisted: true });
    }
  );

  test.each(['checkout', 'file', 'link'] as const)(
    'local registration refuses a source path occupied by a foreign %s before inserting',
    async occupant => {
      const root = await makeHome();
      const path = await gitCheckout(join(root, 'api'), 'https://github.com/acme/api.git');
      const workspace = join(root, '.archon', 'workspaces', 'acme', 'api');
      const source = join(workspace, 'source');
      await mkdir(occupant === 'checkout' ? source : workspace, { recursive: true });
      if (occupant === 'checkout') await writeFile(join(source, 'foreign.txt'), 'foreign');
      else if (occupant === 'file') await writeFile(source, 'foreign');
      else
        await symlink(
          await gitCheckout(join(root, 'other')),
          source,
          process.platform === 'win32' ? 'junction' : 'dir'
        );

      const refusal = await registerRepository(path).catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(ProjectRegistrationError);
      expect(refusal instanceof Error && refusal.message).toContain(source);
      expect(await listCodebaseClaims()).toHaveLength(0);
    }
  );

  test.each(['sql', 'file'] as const)(
    'relative local remotes retain checkout context (%s)',
    async backend => {
      const root = await makeHome();
      const store = await storeFor(backend, root);
      const firstPath = await gitCheckout(join(root, 'a', 'repo'), '../upstream.git');
      const sameRemote = await gitCheckout(join(root, 'a', 'nested', 'repo'), '../../upstream.git');
      const differentRemote = await gitCheckout(join(root, 'b', 'repo'), '../upstream.git');
      const legacy = await store.createCodebase({
        name: 'local-api',
        default_cwd: firstPath,
        repository_url: '../upstream.git',
      });
      const first = await registerInStore(store, firstPath);
      expect(first.codebaseId).toBe(legacy.id);
      await expect(registerInStore(store, sameRemote)).rejects.toThrow(firstPath);
      const second = await registerInStore(store, differentRemote);
      expect(second.codebaseId).not.toBe(first.codebaseId);
      await expect(
        store.createCodebase({
          name: 'bypass',
          default_cwd: sameRemote,
          repository_url: '../../upstream.git',
        })
      ).rejects.toThrow(firstPath);
      expect(await store.listCodebaseClaims()).toHaveLength(2);
    }
  );

  test.each(['sql', 'file'] as const)(
    'refuses two clones using physical and symlink paths to one local remote (%s)',
    async backend => {
      const root = await makeHome();
      const store = await storeFor(backend, root);
      const remote = join(root, 'upstream.git');
      execFileSync('git', ['init', '--bare', '-q', remote]);
      const alias = join(root, 'alias.git');
      await symlink(remote, alias);
      const firstPath = join(root, 'first');
      const secondPath = join(root, 'second');
      execFileSync('git', ['clone', '-q', remote, firstPath]);
      execFileSync('git', ['clone', '-q', alias, secondPath]);
      const first = await registerInStore(store, firstPath);
      expect((await store.findCodebaseByRepoUrl(pathToFileURL(alias).href))?.id).toBe(
        first.codebaseId
      );
      await expect(registerInStore(store, secondPath)).rejects.toThrow(
        `already registered at ${firstPath}`
      );
      await expect(
        store.createCodebase({
          name: 'bypass',
          default_cwd: secondPath,
          repository_url: pathToFileURL(alias).href,
        })
      ).rejects.toThrow(firstPath);
      expect(await store.listCodebaseClaims()).toHaveLength(1);
    }
  );

  test.each(['sql', 'file', 'managed-sql'] as const)(
    'bundle remotes support insertion, lookup and duplicate refusal (%s)',
    async backend => {
      const root = await makeHome();
      const store =
        backend === 'file'
          ? (await createFileWorkflowHost(join(root, 'store'))).records.codebases
          : codebases;
      const upstream = await gitCheckout(join(root, 'upstream'));
      commitEmpty(upstream);
      const bundle = join(root, 'upstream.bundle');
      execFileSync('git', ['-C', upstream, 'bundle', 'create', bundle, '--all']);
      const alias = join(root, 'alias.bundle');
      await symlink(bundle, alias);
      const firstPath = join(root, 'first');
      const secondPath = join(root, 'second');
      execFileSync('git', ['clone', '-q', bundle, firstPath]);
      execFileSync('git', ['clone', '-q', alias, secondPath]);
      const insert = backend === 'managed-sql' ? createManagedCodebase : store.createCodebase;
      const owner = await insert({
        name: 'acme/bundle',
        default_cwd: firstPath,
        repository_url: bundle,
      });
      expect((await store.findCodebaseByRepoUrl(pathToFileURL(alias).href))?.id).toBe(owner.id);
      // A managed row's source was never cloned here, so either refusal wording names it.
      await expect(registerInStore(store, secondPath)).rejects.toThrow(
        `registered at ${owner.default_cwd}`
      );
      await expect(
        insert({
          name: 'bypass',
          default_cwd: secondPath,
          repository_url: alias,
        })
      ).rejects.toThrow(owner.default_cwd);
      expect(await store.listCodebaseClaims()).toHaveLength(1);
    }
  );

  test.each(['sql', 'file'] as const)(
    'registers the first clone of a bundle remote (%s)',
    async backend => {
      const root = await makeHome();
      const store = await storeFor(backend, root);
      const upstream = await gitCheckout(join(root, 'upstream'));
      commitEmpty(upstream);
      const bundle = join(root, 'upstream.bundle');
      execFileSync('git', ['-C', upstream, 'bundle', 'create', bundle, '--all']);
      const checkout = join(root, 'checkout');
      execFileSync('git', ['clone', '-q', bundle, checkout]);
      const result = await registerInStore(store, checkout);
      expect(result.defaultCwd).toBe(checkout);
      expect((await store.findCodebaseByRepoUrl(bundle))?.id).toBe(result.codebaseId);
      expect(await store.listCodebaseClaims()).toHaveLength(1);
    }
  );

  test.each(['sql', 'file'] as const)(
    'one local Git repository owns both root and metadata remote URLs (%s)',
    async backend => {
      const root = await makeHome();
      const store = await storeFor(backend, root);
      const remote = await gitCheckout(join(root, 'upstream'));
      commitEmpty(remote);
      const firstPath = join(root, 'first');
      const secondPath = join(root, 'second');
      execFileSync('git', ['clone', '-q', remote, firstPath]);
      execFileSync('git', ['clone', '-q', join(remote, '.git'), secondPath]);
      const first = await registerInStore(store, firstPath);
      await expect(registerInStore(store, secondPath)).rejects.toThrow(
        `already registered at ${firstPath}`
      );
      await expect(
        store.createCodebase({
          name: 'bypass',
          default_cwd: secondPath,
          repository_url: pathToFileURL(join(remote, '.git')).href,
        })
      ).rejects.toThrow(firstPath);
      expect(
        (await store.findCodebaseByRepoUrl(pathToFileURL(join(remote, '.git')).href))?.id
      ).toBe(first.codebaseId);
      expect(await store.listCodebaseClaims()).toHaveLength(1);
    }
  );

  test.each(['sql', 'file'] as const)(
    'lookup and registration isolate unreadable stored local remotes (%s)',
    async backend => {
      const root = await makeHome();
      const store = await storeFor(backend, root);
      const remote = join(root, 'upstream.git');
      execFileSync('git', ['init', '--bare', '-q', remote]);
      const broken = await store.createCodebase({
        name: 'broken',
        default_cwd: join(root, 'broken'),
        repository_url: remote,
      });
      const known = await store.createCodebase({
        name: 'acme/api',
        default_cwd: join(root, 'known'),
        repository_url: 'https://github.com/acme/api',
      });
      await rm(remote, { recursive: true });
      await symlink(remote, remote);
      const warnings: unknown[] = [];
      setLogLevel('warn');
      setLogSink(line => warnings.push(JSON.parse(line)));
      expect((await store.findCodebaseByRepoUrl('git@github.com:acme/api.git'))?.id).toBe(known.id);
      expect(warnings).toEqual([
        expect.objectContaining({
          msg: 'registration.lookup_legacy_unavailable',
          path: broken.default_cwd,
        }),
      ]);
      expect(await store.findCodebaseByRepoUrl('https://github.com/acme/unknown')).toBeNull();
      const candidate = await gitCheckout(join(root, 'candidate'), 'https://github.com/acme/new');
      const result = await registerInStore(store, candidate);
      expect(result.alreadyExisted).toBe(false);
      expect(await store.listCodebaseClaims()).toHaveLength(3);
    }
  );

  // Restoration lives in cloneRepository; the store only answers the lookup.
  test.each([
    ['sql', false],
    ['file', true],
  ] as const)(
    'restores a missing managed checkout at its persisted path (%s, empty directory: %s)',
    async (backend, emptyDirectory) => {
      const root = await makeHome();
      const store = await storeFor(backend, root);
      const path = join(root, '.archon/workspaces/acme/api-2/source');
      const url = 'https://github.com/acme/api.git';
      if (emptyDirectory) await mkdir(path, { recursive: true });
      const project = await store.createCodebase({
        name: 'acme/api-2',
        default_cwd: path,
        repository_url: url,
      });
      const clone = spyOn(git, 'cloneRepository').mockImplementation(async (_url, target) => {
        await gitCheckout(target, _url);
        return { ok: true, value: undefined };
      });
      const safe = spyOn(git, 'addSafeDirectory').mockResolvedValue(false);
      try {
        const result = await cloneRepository(store, url);
        expect(result.codebaseId).toBe(project.id);
        expect(result.defaultCwd).toBe(path);
        await access(join(path, '.git'));
        expect(await store.listCodebaseClaims()).toHaveLength(1);
        // A second request reuses the restored checkout instead of cloning again.
        await cloneRepository(store, url);
        expect(clone).toHaveBeenCalledTimes(1);
      } finally {
        clone.mockRestore();
        safe.mockRestore();
      }
    }
  );

  test('refuses to recreate a missing operator-owned checkout', async () => {
    const root = await makeHome();
    const path = join(root, 'operator/repo');
    const url = 'https://github.com/acme/api.git';
    await createCodebase({ name: 'acme/api', default_cwd: path, repository_url: url });
    await expect(cloneRepository(codebases, url)).rejects.toThrow(path);
    await expect(access(path)).rejects.toThrow();
  });

  test('managed allocation preserves a local remote relative to the supplied checkout', async () => {
    const root = await makeHome();
    const path = join(root, 'a/repo');
    const project = await createManagedCodebase({
      name: 'acme/api',
      default_cwd: path,
      repository_url: '../upstream.git',
    });
    expect(project.repository_url).toBe(join(root, 'a/upstream.git'));
    expect(
      (await findCodebaseByRepoUrl(pathToFileURL(join(root, 'a/upstream.git')).href))?.id
    ).toBe(project.id);
    await expect(
      createManagedCodebase({
        name: 'other/api',
        default_cwd: join(root, 'a/nested/repo'),
        repository_url: '../../upstream.git',
      })
    ).rejects.toThrow(project.default_cwd);
    expect(await listCodebaseClaims()).toHaveLength(1);
  });

  test('forge registrations allocate distinct names, source paths and storage atomically', async () => {
    const root = await makeHome();
    const projects = await Promise.all([
      createManagedCodebase({
        name: 'acme/api',
        default_cwd: join(root, 'source'),
        repository_url: 'https://github.com/acme/api',
      }),
      createManagedCodebase({
        name: 'acme/api',
        default_cwd: join(root, 'source'),
        repository_url: 'https://gitlab.example/acme/api',
      }),
      createManagedCodebase({
        name: 'acme/api',
        default_cwd: join(root, 'source'),
        repository_url: 'https://gitea.example/acme/api',
      }),
    ]);
    expect(projects.map(project => project.name)).toEqual(['acme/api', 'acme/api-2', 'acme/api-3']);
    expect(new Set(projects.map(project => project.default_cwd)).size).toBe(3);
    expect(new Set(await Promise.all(projects.map(project => storageRoot(project.id)))).size).toBe(
      3
    );
  });

  test('nested forge namespaces register with distinct source and storage roots', async () => {
    const root = await makeHome();
    const projects = [];
    for (const host of ['gitlab.example', 'other.example']) {
      projects.push(
        await createManagedCodebase({
          name: 'org/team/subteam/project',
          default_cwd: join(root, '.archon/workspaces/org/team/subteam/project/source'),
          repository_url: `https://${host}/org/team/subteam/project`,
        })
      );
    }
    expect(new Set(projects.map(project => project.default_cwd)).size).toBe(2);
    expect(projects[0].name).toBe('org/team-subteam-project');
    expect(projects[0].default_cwd).toBe(
      join(root, '.archon/workspaces/org/team-subteam-project/source')
    );
    expect(await storageRoot(projects[1].id)).not.toBe(await storageRoot(projects[0].id));
    for (const project of projects) {
      const projectRoot = await storageRoot(project.id);
      expect(project.default_cwd).toBe(join(projectRoot, 'source'));
      expect(getWorktreeBase(toRepoPath(project.default_cwd), project).base).toBe(
        join(projectRoot, 'worktrees')
      );
    }
  });

  test.each(['github.com', 'gitlab.example', 'gitea.example'])(
    'forge lookup reuses SSH and URL-less registrations on %s',
    async host => {
      const root = await makeHome();
      const path = await gitCheckout(join(root, 'checkout'), `git@${host}:acme/api.git`);
      const project = await createCodebase({
        name: 'My API',
        default_cwd: path,
        repository_url: `git@${host}:acme/api.git`,
      });
      expect((await findCodebaseByRepoUrl(`https://${host}/acme/api`))?.id).toBe(project.id);
      await db.query('UPDATE remote_agent_codebases SET repository_url = NULL WHERE id = $1', [
        project.id,
      ]);
      expect((await findCodebaseByRepoUrl(`https://${host}/acme/api.git`))?.id).toBe(project.id);
      await expect(
        createManagedCodebase({
          name: 'acme/api',
          default_cwd: join(root, 'managed/source'),
          repository_url: `https://${host}/acme/api`,
        })
      ).rejects.toThrow(path);
      expect(await listCodebaseClaims()).toHaveLength(1);
    }
  );

  test.each(['sql', 'file'] as const)(
    '%s lookups route a remote that legacy rows share to the oldest row',
    async backend => {
      const root = await makeHome();
      const store = await storeFor(backend, root);
      const first = await store.createCodebase({
        name: 'acme/one',
        default_cwd: await gitCheckout(join(root, 'first'), 'git@github.com:acme/api.git'),
        repository_url: 'git@github.com:acme/api.git',
      });
      const second = await store.createCodebase({
        name: 'acme/two',
        default_cwd: await gitCheckout(join(root, 'second'), 'git@github.com:acme/api.git'),
        repository_url: 'https://other.example/acme/api',
      });
      // Older binaries registered a second clone of a remote as its own row.
      await store.updateCodebase(second, { repository_url: 'ssh://git@github.com/acme/api' });

      // Forge webhooks spell the remote differently from CLI-registered rows.
      // The last is the younger row's own URL, which gives it no claim over the oldest.
      for (const url of [
        'https://github.com/acme/api',
        'https://github.com/acme/api.git',
        'ssh://git@github.com/acme/api',
      ]) {
        expect((await store.findCodebaseByRepoUrl(url))?.id).toBe(first.id);
      }
      const reused = await cloneRepository(store, 'https://github.com/acme/api');
      expect(reused).toMatchObject({ codebaseId: first.id, alreadyExisted: true });

      await expect(
        store.createCodebase({
          name: 'acme/api',
          default_cwd: join(root, 'third'),
          repository_url: 'https://github.com/acme/api.git',
        })
      ).rejects.toThrow(first.default_cwd);
      expect(await store.listCodebaseClaims()).toHaveLength(2);
    }
  );

  test('a persisted match routes past a readable legacy duplicate', async () => {
    const root = await makeHome();
    const known = await createCodebase({
      name: 'acme/api',
      default_cwd: join(root, 'known'),
      repository_url: 'https://github.com/acme/api',
    });
    const legacy = await gitCheckout(join(root, 'legacy'), 'git@github.com:acme/api.git');
    // Listing order is by name, so 'Legacy' comes first; the older row still wins.
    await db.query(
      "INSERT INTO remote_agent_codebases (name, default_cwd, created_at) VALUES ($1, $2, datetime('now', '+1 minute'))",
      ['Legacy', legacy]
    );
    await createCodebase({ name: 'Unavailable', default_cwd: join(root, 'missing') });
    expect((await findCodebaseByRepoUrl('https://github.com/acme/api'))?.id).toBe(known.id);
    expect((await findCodebaseByRepoUrl('git@github.com:acme/api.git'))?.id).toBe(known.id);
  });

  test('an unrelated project with an invalid stored path does not block lookup or registration', async () => {
    const root = await makeHome();
    const known = await createCodebase({
      name: 'acme/api',
      default_cwd: await gitCheckout(join(root, 'known'), 'git@github.com:acme/api.git'),
      repository_url: 'git@github.com:acme/api.git',
    });
    // Rows written before default_cwd validation; reading one must fail only for its own project.
    for (const [name, path] of [
      ['Broken', 'projects/repo'],
      ['Empty', ''],
      ['Here', '.'],
    ]) {
      await db.query('INSERT INTO remote_agent_codebases (name, default_cwd) VALUES ($1, $2)', [
        name,
        path,
      ]);
    }
    // A relative stored path names no checkout, not even this process's directory.
    async function inDirectory<T>(path: string, run: () => Promise<T>): Promise<T> {
      const previous = process.cwd();
      process.chdir(path);
      try {
        return await run();
      } finally {
        process.chdir(previous);
      }
    }

    // Webhook routing: a spelling miss and an unknown remote.
    expect((await findCodebaseByRepoUrl('https://github.com/acme/api'))?.id).toBe(known.id);
    expect(await findCodebaseByRepoUrl('https://github.com/acme/new')).toBeNull();

    // Registration: a refusal, a new remote, the process's own remote, and a folder.
    await expect(
      registerRepository(await gitCheckout(join(root, 'second'), 'https://github.com/acme/api'))
    ).rejects.toThrow(known.default_cwd);
    const cwdCheckout = await gitCheckout(join(root, 'cwd'), 'https://github.com/acme/cwd');
    const own = await inDirectory(cwdCheckout, async () =>
      registerRepository(await gitCheckout(join(root, 'own'), 'https://github.com/acme/cwd'))
    );
    expect(own.alreadyExisted).toBe(false);
    await mkdir(join(root, 'notes'));
    expect((await registerFolder(join(root, 'notes'))).alreadyExisted).toBe(false);

    // Reuse of a linked worktree whose primary keeps its Git directory elsewhere.
    const primary = join(root, 'separate', 'primary');
    const linked = join(root, 'separate', 'linked');
    await mkdir(primary, { recursive: true });
    execFileSync('git', ['-C', primary, 'init', '-q', '--separate-git-dir', join(root, 'meta')]);
    commitEmpty(primary);
    execFileSync('git', ['-C', primary, 'worktree', 'add', '-q', '-b', 'linked', linked]);
    const separate = await registerRepository(primary);
    expect(await inDirectory(primary, () => registerRepository(linked))).toMatchObject({
      codebaseId: separate.codebaseId,
      alreadyExisted: true,
    });

    // /clone: reuse of a registered remote and a fresh clone.
    expect(await cloneRepository(codebases, 'https://github.com/acme/api')).toMatchObject({
      codebaseId: known.id,
      alreadyExisted: true,
    });
    const clone = spyOn(git, 'cloneRepository').mockImplementation(async (_url, path) => {
      await gitCheckout(path, 'https://github.com/acme/new');
      return { ok: true, value: undefined };
    });
    try {
      expect((await cloneRepository(codebases, 'https://github.com/acme/new')).alreadyExisted).toBe(
        false
      );
    } finally {
      clone.mockRestore();
    }

    // Cleanup of an unowned checkout inside the process's directory.
    const stray = await gitCheckout(join(cwdCheckout, 'stray'));
    const remove = mock(async (detached: string) => fsPromises.rm(detached, { recursive: true }));
    await inDirectory(cwdCheckout, () => removeCheckoutUnlessRegistered(codebases, stray, remove));
    await expect(access(stray)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test.each(['sql', 'file'] as const)(
    '%s insert-time storage conflicts are registration refusals',
    async backend => {
      const root = await makeHome();
      const store = await storeFor(backend, root);
      await store.createCodebase({ name: 'app', kind: 'folder', default_cwd: join(root, 'a') });
      const refusal = await store
        .createCodebase({ name: 'app', kind: 'folder', default_cwd: join(root, 'b') })
        .catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(ProjectRegistrationError);
      expect(refusal instanceof Error && refusal.message).toContain('storage');
    }
  );

  test('unreadable incoming remote configuration refuses registration', async () => {
    const root = await makeHome();
    const path = await gitCheckout(join(root, 'incoming'), 'https://github.com/acme/api.git');
    await mkdir(join(path, '.archon'));
    await writeFile(join(path, '.archon/config.yaml'), 'worktree: [');
    await expect(registerRepository(path)).rejects.toThrow(path);
    expect(await listCodebaseClaims()).toHaveLength(0);
  });

  test.each(['unowned', 'owned'] as const)(
    'a checkout with several remotes and no origin registers without a URL unless one is %s',
    async state => {
      const root = await makeHome();
      const owner =
        state === 'owned'
          ? await registerRepository(
              await gitCheckout(join(root, 'registered'), 'https://mirror.example/acme/api')
            )
          : null;
      const path = await gitCheckout(join(root, 'incoming'), 'https://github.com/acme/api.git');
      execFileSync('git', ['-C', path, 'remote', 'rename', 'origin', 'upstream']);
      execFileSync('git', [
        '-C',
        path,
        'remote',
        'add',
        'mirror',
        'https://mirror.example/acme/api',
      ]);
      if (owner) {
        await expect(registerRepository(path)).rejects.toThrow(owner.defaultCwd);
        expect(await listCodebaseClaims()).toHaveLength(1);
      } else {
        expect(await registerRepository(path)).toMatchObject({
          name: 'incoming',
          repositoryUrl: null,
          defaultCwd: path,
          alreadyExisted: false,
        });
      }
    }
  );

  test.each(['sql', 'file'] as const)(
    'direct %s registration refuses a readable legacy remote owner',
    async backend => {
      const root = await makeHome();
      const store = await storeFor(backend, root);
      const path = await gitCheckout(join(root, 'legacy'), 'git@gitlab.example:acme/api.git');
      await store.createCodebase({ name: 'Legacy API', default_cwd: path });
      await expect(
        store.createCodebase({
          name: 'acme/api',
          default_cwd: join(root, 'second'),
          repository_url: 'https://gitlab.example/acme/api',
        })
      ).rejects.toThrow(path);
      expect(await store.listCodebaseClaims()).toHaveLength(1);
    }
  );

  test.each([
    ['sql', 'persisted'],
    ['file', 'persisted'],
    ['sql', 'legacy'],
    ['file', 'legacy'],
  ] as const)(
    'direct %s URL-less registration refuses a %s remote owner',
    async (backend, owner) => {
      const root = await makeHome();
      const store = await storeFor(backend, root);
      const first = await store.createCodebase({
        name: 'Original API',
        default_cwd: await gitCheckout(join(root, 'first'), 'https://gitlab.example/acme/api'),
        repository_url: owner === 'persisted' ? 'https://gitlab.example/acme/api' : undefined,
      });
      const second = await gitCheckout(join(root, 'second'), 'git@gitlab.example:acme/api.git');
      await expect(
        store.createCodebase({ name: 'Another API', default_cwd: second })
      ).rejects.toThrow(`already registered at ${first.default_cwd}`);
      expect((await store.listCodebaseClaims()).map(row => row.id)).toEqual([first.id]);
      expect((await store.findCodebaseByRepoUrl('https://gitlab.example/acme/api'))?.id).toBe(
        first.id
      );
    }
  );

  // Both stores share findRemoteOwner; each state, owner and backend appears at least once.
  test.each([
    ['missing', 'persisted', 'sql'],
    ['corrupt', 'persisted', 'file'],
    ['missing', 'legacy', 'file'],
    ['corrupt', 'legacy', 'sql'],
    ['ambiguous', 'legacy', 'file'],
  ] as const)(
    'remote reuse survives an unrelated %s checkout with a %s owner (%s)',
    async (state, owner, backend) => {
      const root = await makeHome();
      const store = await storeFor(backend, root);
      const legacyPath = join(root, 'legacy');
      if (state !== 'missing') {
        await gitCheckout(
          legacyPath,
          state === 'ambiguous' ? 'https://github.com/unknown/api' : undefined
        );
        await mkdir(join(legacyPath, '.archon'));
        if (state === 'corrupt')
          await writeFile(join(legacyPath, '.archon/config.yaml'), 'worktree: [');
        else {
          execFileSync('git', ['-C', legacyPath, 'remote', 'rename', 'origin', 'upstream']);
          execFileSync('git', [
            '-C',
            legacyPath,
            'remote',
            'add',
            'mirror',
            'https://mirror.example/api',
          ]);
        }
      }
      await store.createCodebase({ name: 'Legacy', default_cwd: legacyPath });
      const known = await store.createCodebase({
        name: 'acme/api',
        default_cwd: await gitCheckout(join(root, 'known'), 'https://github.com/acme/api.git'),
        repository_url: owner === 'persisted' ? 'https://github.com/acme/api' : undefined,
      });
      const warnings: unknown[] = [];
      setLogLevel('warn');
      setLogSink(line => warnings.push(JSON.parse(line)));
      expect((await store.findCodebaseByRepoUrl('git@github.com:acme/api.git'))?.id).toBe(known.id);
      // A checkout with several remotes and no origin owns none of them; it is not unreadable.
      if (state === 'ambiguous') {
        expect(await store.findCodebaseByRepoUrl('https://github.com/unknown/api')).toBeNull();
        expect(await store.findCodebaseByRepoUrl('https://mirror.example/api')).toBeNull();
      } else {
        // The operator gets evidence naming the unreadable project.
        expect(warnings).toContainEqual(expect.objectContaining({ path: legacyPath }));
      }
      expect(await store.findCodebaseByRepoUrl('https://github.com/acme/new')).toBeNull();
      const localPath = await gitCheckout(join(root, 'local'), 'https://github.com/acme/local');
      const local = await registerInStore(store, localPath);
      expect(local.alreadyExisted).toBe(false);
      const clone = spyOn(git, 'cloneRepository').mockImplementation(async (_url, path) => {
        await gitCheckout(path, 'https://github.com/acme/new');
        return { ok: true, value: undefined };
      });
      try {
        const reopened = await cloneRepository(store, 'https://github.com/acme/api.git');
        expect(reopened).toMatchObject({ codebaseId: known.id, alreadyExisted: true });
        const fresh = await cloneRepository(store, 'https://github.com/acme/new');
        expect(fresh.alreadyExisted).toBe(false);
        expect(await store.listCodebaseClaims()).toHaveLength(4);
      } finally {
        clone.mockRestore();
      }
      if (backend === 'sql') {
        const managed = await createManagedCodebase({
          name: 'acme/managed',
          default_cwd: join(root, 'managed'),
          repository_url: 'https://github.com/acme/managed',
        });
        expect(managed.repository_url).toBe('https://github.com/acme/managed');
      }
    }
  );

  test.each(['remote', 'name'] as const)(
    'removes a new managed checkout when a concurrent %s claim rejects insertion, then retries',
    async claim => {
      const root = await makeHome();
      const url = 'https://github.com/acme/api.git';
      const target = join(root, '.archon', 'workspaces', 'acme', 'api', 'source');
      const ownerPath = join(root, 'other');
      const clone = spyOn(git, 'cloneRepository').mockImplementation(async (_url, path) => {
        await mkdir(join(path, '.git'), { recursive: true });
        return { ok: true, value: undefined };
      });
      const safeDirectory = spyOn(git, 'addSafeDirectory').mockResolvedValue(false);
      const racingStore = {
        ...codebases,
        createCodebase: async (...[input, options]: Parameters<typeof createCodebase>) => {
          await createCodebase({
            name: claim === 'name' ? input.name : 'Remote owner',
            repository_url: claim === 'remote' ? url : 'https://other.example/acme/api.git',
            default_cwd: ownerPath,
          });
          return createCodebase(input, options);
        },
      };
      try {
        // The remote's owner is this caller's project, and its checkout is missing.
        await expect(cloneRepository(racingStore, url)).rejects.toThrow(
          claim === 'remote' ? 'checkout is missing' : 'storage'
        );
        await expect(access(target)).rejects.toThrow();
        expect(await fsPromises.readdir(dirname(target))).toEqual([]);
        const [owner] = await listCodebaseClaims();
        expect(await listCodebaseClaims()).toMatchObject([{ default_cwd: ownerPath }]);

        if (claim === 'remote') await codebases.deleteCodebase(owner.id);
        const retried = await cloneRepository(codebases, url);
        const expectedPath = join(
          root,
          '.archon',
          'workspaces',
          'acme',
          claim === 'remote' ? 'api' : 'api-2',
          'source'
        );
        expect(retried.defaultCwd).toBe(expectedPath);
        expect((await getCodebase(retried.codebaseId))?.default_cwd).toBe(expectedPath);
        await access(join(expectedPath, '.git'));
      } finally {
        clone.mockRestore();
        safeDirectory.mockRestore();
      }
    }
  );

  test.each(['remote', 'name'] as const)(
    'a clone that loses its target to another request through a %s claim leaves that checkout alone',
    async claim => {
      const root = await makeHome();
      const url = 'https://github.com/acme/api.git';
      const target = join(root, '.archon', 'workspaces', 'acme', 'api', 'source');
      const clone = spyOn(git, 'cloneRepository').mockImplementation(async (_url, path) => {
        await gitCheckout(path, url);
        return { ok: true, value: undefined };
      });
      const safeDirectory = spyOn(git, 'addSafeDirectory').mockResolvedValue(false);
      let ownerId: string | undefined;
      const racingStore = {
        ...codebases,
        createCodebase: async (...[input, options]: Parameters<typeof createCodebase>) => {
          await gitCheckout(target, claim === 'remote' ? url : 'https://other.example/acme/api');
          if (claim === 'remote') {
            ownerId = (await registerRepository(target)).codebaseId;
          } else {
            ownerId = (
              await createCodebase({ ...input, repository_url: 'https://other.example/acme/api' })
            ).id;
          }
          await writeFile(join(target, 'operator-work.txt'), 'keep my work');
          return createCodebase(input, options);
        },
      };
      try {
        const result = cloneRepository(racingStore, url);
        // The same remote is this caller's project; another remote only took its name.
        if (claim === 'remote') {
          expect(await result).toMatchObject({ codebaseId: ownerId, alreadyExisted: true });
        } else {
          await expect(result).rejects.toThrow(
            `Project storage for "acme/api" is already owned by "acme/api" at ${target}`
          );
        }
        expect(await fsPromises.readdir(dirname(target))).not.toContainEqual(
          expect.stringContaining('.cloning-')
        );
        expect(await readFile(join(target, 'operator-work.txt'), 'utf8')).toBe('keep my work');
        expect(await listCodebaseClaims()).toMatchObject([{ id: ownerId, default_cwd: target }]);
      } finally {
        clone.mockRestore();
        safeDirectory.mockRestore();
      }
    }
  );

  test.each(['sql', 'file'] as const)(
    '%s clone that loses its remote to an independent repository removes its checkout and returns that project',
    async backend => {
      const root = await makeHome();
      const store = await storeFor(backend, root);
      const url = 'https://github.com/acme/api.git';
      const target = join(root, '.archon', 'workspaces', 'acme', 'api', 'source');
      const ownerPath = await gitCheckout(join(root, 'independent'), url);
      await writeFile(join(ownerPath, 'operator-work.txt'), 'keep my work');
      const clone = spyOn(git, 'cloneRepository').mockImplementation(async (_url, path) => {
        await gitCheckout(path, url);
        return { ok: true, value: undefined };
      });
      const racingStore = {
        ...store,
        createCodebase: async (...[input, options]: Parameters<typeof createCodebase>) => {
          await store.createCodebase({ ...input, name: 'Remote owner', default_cwd: ownerPath });
          return store.createCodebase(input, options);
        },
      };
      try {
        expect(await cloneRepository(racingStore, url)).toMatchObject({
          defaultCwd: ownerPath,
          alreadyExisted: true,
        });
        await expect(access(target)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await readFile(join(ownerPath, 'operator-work.txt'), 'utf8')).toBe('keep my work');
        expect(
          execFileSync('git', ['-C', ownerPath, 'status', '--porcelain'], { encoding: 'utf8' })
        ).toContain('operator-work.txt');
        expect(await store.listCodebaseClaims()).toMatchObject([{ default_cwd: ownerPath }]);
      } finally {
        clone.mockRestore();
      }
    }
  );

  test.each(['sql', 'file'] as const)(
    '%s insert that fails after placement preserves a linked worktree registered before cleanup',
    async backend => {
      const root = await makeHome();
      const store = await storeFor(backend, root);
      const url = 'https://github.com/acme/api.git';
      const worktree = join(root, 'linked');
      const clone = spyOn(git, 'cloneRepository').mockImplementation(async (_url, path) => {
        await gitCheckout(path, url);
        commitEmpty(path);
        return { ok: true, value: undefined };
      });
      const racingStore = {
        ...store,
        createCodebase: async (...[input, options]: Parameters<typeof createCodebase>) => {
          await options?.place?.();
          execFileSync('git', [
            '-C',
            input.default_cwd,
            'worktree',
            'add',
            '-qb',
            'linked',
            worktree,
          ]);
          await store.createCodebase({ ...input, default_cwd: worktree });
          await writeFile(join(worktree, 'operator-work.txt'), 'keep my work');
          throw new Error('insert failed');
        },
      };
      try {
        expect(await cloneRepository(racingStore, url)).toMatchObject({
          defaultCwd: worktree,
          alreadyExisted: true,
        });
        expect(await readFile(join(worktree, 'operator-work.txt'), 'utf8')).toBe('keep my work');
        expect(
          execFileSync('git', ['-C', worktree, 'status', '--porcelain'], { encoding: 'utf8' })
        ).toContain('operator-work.txt');
        expect(await store.listCodebaseClaims()).toMatchObject([{ default_cwd: worktree }]);
      } finally {
        clone.mockRestore();
      }
    }
  );

  // Both stores share removeCheckoutUnlessRegistered; one failure code per backend.
  test.each([
    { backend: 'sql', code: 'ELOOP' },
    { backend: 'file', code: 'EACCES' },
  ] as const)(
    '$backend cleanup removes an unowned checkout past a project whose path fails with $code',
    async ({ backend, code }) => {
      // Windows has no chmod-based access denial, and root ignores it.
      if (code === 'EACCES' && (process.platform === 'win32' || process.getuid?.() === 0)) return;
      const root = await makeHome();
      const store = await storeFor(backend, root);
      const locked = join(root, 'locked');
      const unreadable =
        code === 'ELOOP' ? join(root, 'loop') : await gitCheckout(join(locked, 'project'));
      await store.createCodebase({ name: 'owner', kind: 'folder', default_cwd: unreadable });
      if (code === 'ELOOP')
        await fsPromises.symlink(
          unreadable,
          unreadable,
          process.platform === 'win32' ? 'junction' : 'dir'
        );
      else await fsPromises.chmod(locked, 0o000);
      const checkout = await gitCheckout(join(root, 'fresh'), 'https://github.com/acme/api.git');
      const remove = mock(async (detached: string) => {
        await fsPromises.rm(detached, { recursive: true });
      });
      const warnings: string[] = [];
      setLogSink(line => {
        warnings.push(line);
      });
      try {
        await removeCheckoutUnlessRegistered(store, checkout, remove);
      } finally {
        if (code === 'EACCES') await fsPromises.chmod(locked, 0o755);
      }

      await expect(access(checkout)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(warnings.join('\n')).toContain('registration.checkout_identity_unavailable');
    }
  );

  test.each(['sql', 'file'] as const)(
    '%s cleanup removes an unowned checkout past a project with broken Git metadata',
    async backend => {
      const root = await makeHome();
      const store = await storeFor(backend, root);
      const broken = await gitCheckout(join(root, 'broken'), 'https://github.com/acme/broken.git');
      await store.createCodebase({ name: 'acme/broken', default_cwd: broken });
      await rm(join(broken, '.git'), { recursive: true });
      const checkout = await gitCheckout(join(root, 'fresh'), 'https://github.com/acme/api.git');
      const remove = mock(async (detached: string) => {
        await fsPromises.rm(detached, { recursive: true });
      });

      await removeCheckoutUnlessRegistered(store, checkout, remove);

      await expect(access(checkout)).rejects.toMatchObject({ code: 'ENOENT' });
      await access(broken);
    }
  );

  test('concurrent folder claims cannot insert two owners of one storage root', async () => {
    const root = await makeHome();
    await mkdir(join(root, 'a'));
    await mkdir(join(root, 'b'));
    const results = await Promise.allSettled([
      registerFolder(join(root, 'a'), 'My App'),
      registerFolder(join(root, 'b'), 'my-app'),
    ]);
    const projects = await listCodebaseClaims();
    const roots = await Promise.all(projects.map(project => storageRoot(project.id)));
    expect(new Set(roots.map(root => root.toLowerCase())).size).toBe(projects.length);
    expect(results.some(result => result.status === 'fulfilled')).toBe(true);
    for (const result of results) {
      if (result.status === 'rejected') {
        expect(result.reason).toBeInstanceOf(ProjectRegistrationError);
        expect(String(result.reason)).toContain('storage');
      }
    }
  });

  test('a sole upstream remote still belongs to its registered checkout', async () => {
    const root = await makeHome();
    const first = await gitCheckout(join(root, 'first'), 'https://github.com/acme/api.git');
    const second = await gitCheckout(join(root, 'second'), 'https://github.com/acme/api.git');
    for (const path of [first, second]) {
      execFileSync('git', ['-C', path, 'remote', 'rename', 'origin', 'upstream']);
    }
    await createCodebase({ name: 'Legacy API', default_cwd: first });
    await expect(registerRepository(second)).rejects.toThrow(`already registered at ${first}`);
    expect(await listCodebaseClaims()).toHaveLength(1);
  });

  test('removing a row whose checkout is gone, as its refusal offers, lets registration proceed', async () => {
    const root = await makeHome();
    const repo = await gitCheckout(join(root, 'repo'), 'https://github.com/acme/api.git');
    execFileSync('git', ['-C', repo, 'remote', 'add', 'fork', 'https://github.com/acme/fork.git']);
    const gone = await createCodebase({
      name: 'acme/fork',
      repository_url: 'https://github.com/acme/fork.git',
      default_cwd: join(root, 'removed-worktree'),
    });
    await expect(registerRepository(repo)).rejects.toThrow(
      '\n  archon project remove --project acme/fork\n'
    );

    await deleteProject(gone);
    const registered = await registerRepository(repo);
    expect(registered).toMatchObject({ alreadyExisted: false, defaultCwd: repo });
    expect((await listCodebaseClaims()).map(row => row.default_cwd)).toEqual([repo]);
  });

  test('legacy URL rewriting is resolved by Git before comparing remotes', async () => {
    const root = await makeHome();
    const first = await gitCheckout(join(root, 'first'), 'shortcut:acme/api.git');
    execFileSync('git', ['-C', first, 'config', 'url.https://github.com/.insteadOf', 'shortcut:']);
    const second = await gitCheckout(join(root, 'second'), 'https://github.com/acme/api.git');
    await createCodebase({ name: 'Legacy API', default_cwd: first });
    await expect(registerRepository(second)).rejects.toThrow(`already registered at ${first}`);
    expect(await listCodebaseClaims()).toHaveLength(1);
  });

  test('a project name that differs only by case from another kind gets a suffix', async () => {
    const root = await makeHome();
    const repo = await registerRepository(await gitCheckout(join(root, 'repo')), {
      name: 'my-app',
    });
    await mkdir(join(root, 'folder'));
    const folder = await registerFolder(join(root, 'folder'), 'My-App');

    expect(folder.codebaseId).not.toBe(repo.codebaseId);
    expect(folder.name).toBe('My-App-2');
    await mkdir(join(root, 'other'));
    await expect(
      createCodebase({ name: 'MY-APP', default_cwd: join(root, 'other'), kind: 'folder' })
    ).rejects.toThrow('already owned by "my-app"');
  });

  test('repos without a remote that share a folder name get separate storage', async () => {
    const root = await makeHome();
    const work = await gitCheckout(join(root, 'work', 'api'));
    const personal = await gitCheckout(join(root, 'personal', 'api'));

    const a = await registerRepository(work);
    const b = await registerRepository(personal);

    expect(b.codebaseId).not.toBe(a.codebaseId);
    expect(a.name).toBe('api');
    expect(b.name).toBe('_local/api-2');
    expect(await storageRoot(b.codebaseId)).not.toBe(await storageRoot(a.codebaseId));
  });

  test('a repo whose owner/repo name is taken by another remote gets a suffixed name', async () => {
    const root = await makeHome();
    const github = await gitCheckout(join(root, 'gh', 'api'), 'https://github.com/acme/api.git');
    const gitlab = await gitCheckout(join(root, 'gl', 'api'), 'git@gitlab.example:acme/api.git');

    const a = await registerRepository(github);
    const b = await registerRepository(gitlab);

    expect(a.name).toBe('acme/api');
    expect(b.name).toBe('acme/api-2');
    expect(await storageRoot(b.codebaseId)).not.toBe(await storageRoot(a.codebaseId));
  });

  test.each(['https://github.com/acme/app.git', 'https://github.com/acme/app.git/'])(
    'a second clone of a registered remote is refused, naming the registered checkout: %s',
    async remote => {
      const root = await makeHome();
      const first = await gitCheckout(join(root, 'prod', 'app'), remote);
      const second = await gitCheckout(join(root, 'dev', 'app'), 'git@github.com:acme/app.git');
      const registered = await registerRepository(first);
      await expect(registerRepository(second)).rejects.toThrow(`already registered at ${first}`);
      expect((await listCodebaseClaims()).map(codebase => codebase.id)).toEqual([
        registered.codebaseId,
      ]);
    }
  );

  test('a remote already registered under a suffix is still refused', async () => {
    const root = await makeHome();
    const github = await gitCheckout(join(root, 'github'), 'https://github.com/acme/api.git');
    const gitlab = await gitCheckout(join(root, 'gitlab'), 'https://gitlab.example/acme/api.git');
    const second = await gitCheckout(join(root, 'second'), 'git@gitlab.example:acme/api.git');
    await registerRepository(github);
    const registered = await registerRepository(gitlab);

    await expect(registerRepository(second)).rejects.toThrow(
      `Project "${registered.name}" is already registered at ${gitlab}`
    );
    expect(await listCodebaseClaims()).toHaveLength(2);
  });

  test('a no-remote repo can take a free suffix when a managed row owns its basename', async () => {
    const root = await makeHome();
    const managed = join(root, '.archon', 'workspaces', '_local', 'api', 'source');
    const first = await createCodebase({ name: 'api', default_cwd: managed });
    const local = await gitCheckout(join(root, 'local', 'api'));
    const registered = await registerRepository(local);

    expect(registered.name).toBe('_local/api-2');
    expect(await storageRoot(registered.codebaseId)).not.toBe(await storageRoot(first.id));
  });

  test('suffix selection skips occupied names and storage and is stable on re-registration', async () => {
    const root = await makeHome();
    for (const name of ['a', 'b', 'c']) await mkdir(join(root, name));
    const first = await registerFolder(join(root, 'a'), 'My App');
    await registerFolder(join(root, 'b'), 'my-app-2');
    const third = await registerFolder(join(root, 'c'), 'my-app');
    expect(third.name).toBe('my-app-3');
    expect(await storageRoot(third.codebaseId)).not.toBe(await storageRoot(first.codebaseId));
    expect((await registerFolder(join(root, 'c'))).codebaseId).toBe(third.codebaseId);
    // The name it asked for is not the name it holds, so `--project my-app` would miss it.
    await expect(registerFolder(join(root, 'c'), 'my-app')).rejects.toThrow('"my-app-3"');
    expect((await getCodebase(first.codebaseId))?.name).toBe('My App');
  });

  test('a custom repository name uses the same source and storage root and cannot bypass remote refusal', async () => {
    const root = await makeHome();
    const first = await gitCheckout(join(root, 'first', 'api'), 'https://github.com/acme/api.git');
    const second = await gitCheckout(join(root, 'second', 'api'), 'git@github.com:acme/api.git');
    const registered = await registerRepository(first, { name: 'My API' });
    const storage = await storageRoot(registered.codebaseId);
    expect(registered.name).toBe('My API');
    expect(await realpath(join(storage, 'source'))).toBe(first);
    await mkdir(join(storage, 'state'));
    const state = join(storage, 'state', 'ledger.txt');
    await writeFile(state, 'first project');
    await expect(registerRepository(second, { name: 'Different name' })).rejects.toThrow(
      `Project "My API" is already registered at ${first}`
    );
    expect(await readFile(state, 'utf8')).toBe('first project');
  });

  test.each([
    ['forge-a:acme/api.git', 'forge-b:acme/api.git'],
    ['https://forge.example:8443/acme/api.git', 'https://forge.example:9443/acme/api.git'],
    ['https://forge.example/acme/API.git', 'https://forge.example/acme/api.git'],
  ])('distinct remotes keep separate identities (%s, %s)', async (aUrl, bUrl) => {
    const root = await makeHome();
    const a = await registerRepository(await gitCheckout(join(root, 'a'), aUrl));
    const b = await registerRepository(await gitCheckout(join(root, 'b'), bUrl));
    expect(b.codebaseId).not.toBe(a.codebaseId);
    expect(await storageRoot(b.codebaseId)).not.toBe(await storageRoot(a.codebaseId));
  });

  test.each(['sql', 'file'] as const)(
    'username-free SCP remote supports equivalent lookup and refusal (%s)',
    async backend => {
      const root = await makeHome();
      const store = await storeFor(backend, root);
      const path = await gitCheckout(join(root, 'api'), 'forge-a:acme/api.git');
      const registered = await registerInStore(store, path);
      for (const url of ['git@forge-a:acme/api.git', 'https://forge-a/acme/api.git']) {
        expect((await store.findCodebaseByRepoUrl(url))?.id).toBe(registered.codebaseId);
        await expect(
          store.createCodebase({
            name: 'duplicate',
            default_cwd: join(root, 'other'),
            repository_url: url,
          })
        ).rejects.toThrow(path);
      }
    }
  );

  test.each([false, true])(
    'a linked worktree still resolves to its project (configured upstream: %s)',
    async configured => {
      const root = await makeHome();
      const primary = await gitCheckout(join(root, 'app'), 'https://github.com/acme/linked.git');
      commitEmpty(primary);
      const linked = join(root, 'app-feature');
      execFileSync('git', ['-C', primary, 'worktree', 'add', '-q', '-b', 'feature', linked]);
      if (configured) {
        execFileSync('git', [
          '-C',
          primary,
          'remote',
          'add',
          'upstream',
          'https://github.com/acme/linked.git',
        ]);
        execFileSync('git', [
          '-C',
          primary,
          'remote',
          'set-url',
          'origin',
          'https://github.com/foreign/linked.git',
        ]);
        await mkdir(join(primary, '.archon'));
        await writeFile(join(primary, '.archon', 'config.yaml'), 'worktree:\n  remote: upstream\n');
      }
      const registered = await registerRepository(primary);

      const again = await registerRepository(linked);

      expect(again.alreadyExisted).toBe(true);
      expect(again.codebaseId).toBe(registered.codebaseId);
    }
  );
});

// Two registrations of one unregistered checkout race: each reads "not registered" outside
// the store lock. The race is staged by wrapping the store, never by timing.
describe('concurrent registrations of one checkout', () => {
  type Store = IWorkflowHostStore['codebases'];

  async function rowsAt(store: Store, path: string): Promise<number> {
    return (await store.listCodebaseClaims()).filter(row => row.default_cwd === path).length;
  }

  test.each(['sql', 'file'] as const)(
    'a caller that read "not registered" before the other committed gets its project (%s)',
    async backend => {
      const root = await makeHome();
      const store = await storeFor(backend, root);
      const path = await gitCheckout(join(root, 'project'));
      let winner: Awaited<ReturnType<typeof registerInStore>> | undefined;
      const loser: Store = {
        ...store,
        // The other registration commits after this caller claimed the same name and storage.
        createCodebase: async input => {
          winner = await registerInStore(store, path);
          return store.createCodebase(input);
        },
      };

      const result = await registerInStore(loser, path);

      expect(winner?.alreadyExisted).toBe(false);
      expect(result).toMatchObject({ codebaseId: winner?.codebaseId, alreadyExisted: true });
      expect(await rowsAt(store, path)).toBe(1);
    }
  );

  test.each([
    { backend: 'sql', withRemote: false },
    { backend: 'file', withRemote: false },
    { backend: 'sql', withRemote: true },
    { backend: 'file', withRemote: true },
  ] as const)(
    'a caller whose lookup missed a committed registration gets that project ($backend, remote: $withRemote)',
    async ({ backend, withRemote }) => {
      const root = await makeHome();
      const store = await storeFor(backend, root);
      const remote = withRemote ? 'https://github.com/acme/project.git' : undefined;
      const path = await gitCheckout(join(root, 'project'), remote);
      const winner = await registerInStore(store, path);
      let missed = false;
      const loser: Store = {
        ...store,
        // The first lookup ran before the other registration committed.
        findCodebaseByDefaultCwd: async cwd => {
          if (missed) return store.findCodebaseByDefaultCwd(cwd);
          missed = true;
          return null;
        },
      };

      const result = await registerInStore(loser, path);

      expect(result).toMatchObject({ codebaseId: winner.codebaseId, alreadyExisted: true });
      expect(await rowsAt(store, path)).toBe(1);
      // No storage under a second name that nothing owns.
      const [owner, repo] = withRemote ? ['acme', 'project-2'] : ['_local', 'project-2'];
      await expect(access(getProjectSourcePath(owner, repo))).rejects.toThrow();
    }
  );

  test.each(['sql', 'file'] as const)(
    'a different checkout that took the name first still refuses this one (%s)',
    async backend => {
      const root = await makeHome();
      const store = await storeFor(backend, root);
      const path = await gitCheckout(join(root, 'project'));
      const other = join(root, 'other');
      await mkdir(other);
      const loser: Store = {
        ...store,
        createCodebase: async input => {
          await store.createCodebase({ ...input, default_cwd: other, kind: 'folder' });
          return store.createCodebase(input);
        },
      };

      await expect(registerInStore(loser, path)).rejects.toThrow(
        'Project storage for "project" is already owned by "project" at ' + other
      );
      expect(await rowsAt(store, path)).toBe(0);
    }
  );
});

// The same race for a folder project: the loser must get the winner, not the store's refusal.
describe('concurrent registrations of one folder', () => {
  type Store = IWorkflowHostStore['codebases'];
  type Registered = Awaited<ReturnType<typeof registerFolderInStore>>;

  async function rowsAt(store: Store, path: string): Promise<number> {
    return (await store.listCodebaseClaims()).filter(row => row.default_cwd === path).length;
  }

  async function folder(root: string): Promise<string> {
    const path = join(root, 'notes');
    await mkdir(path);
    return path;
  }

  test.each(['sql', 'file'] as const)(
    'a caller that read "not registered" before the other committed gets its project (%s)',
    async backend => {
      const root = await makeHome();
      const store = await storeFor(backend, root);
      const path = await folder(root);
      let winner: Registered | undefined;
      const loser: Store = {
        ...store,
        createCodebase: async input => {
          winner = await registerFolderInStore(store, path);
          return store.createCodebase(input);
        },
      };

      const result = await registerFolderInStore(loser, path);

      expect(winner?.alreadyExisted).toBe(false);
      expect(result).toMatchObject({ codebaseId: winner?.codebaseId, alreadyExisted: true });
      expect(await rowsAt(store, path)).toBe(1);
    }
  );

  /** A store whose first path lookup ran before the other registration committed. */
  function missingFirstLookup(store: Store): Store {
    let missed = false;
    return {
      ...store,
      findCodebaseByDefaultCwd: async cwd => {
        if (missed) return store.findCodebaseByDefaultCwd(cwd);
        missed = true;
        return null;
      },
    };
  }

  test.each(['sql', 'file'] as const)(
    'a caller whose lookup missed a committed registration gets that project (%s)',
    async backend => {
      const root = await makeHome();
      const store = await storeFor(backend, root);
      const path = await folder(root);
      const winner = await registerFolderInStore(store, path);

      const result = await registerFolderInStore(missingFirstLookup(store), path);

      expect(result).toMatchObject({ codebaseId: winner.codebaseId, alreadyExisted: true });
      expect(await rowsAt(store, path)).toBe(1);
      // No storage under a second name that nothing owns.
      await expect(access(getFolderProjectRoot(slugifyFolderName('notes-2')))).rejects.toThrow();
    }
  );

  test.each(['sql', 'file'] as const)(
    'a late caller naming the project differently is refused (%s)',
    async backend => {
      const root = await makeHome();
      const store = await storeFor(backend, root);
      const path = await folder(root);
      await registerFolderInStore(store, path);

      await expect(
        registerFolderInStore(missingFirstLookup(store), path, 'Other Notes')
      ).rejects.toThrow('name applies only to initial registration');
      expect(await rowsAt(store, path)).toBe(1);
      await expect(
        access(getFolderProjectRoot(slugifyFolderName('Other Notes')))
      ).rejects.toThrow();
    }
  );

  test.each(['sql', 'file'] as const)(
    'a repo committed at the path during the race refuses the folder (%s)',
    async backend => {
      const root = await makeHome();
      const store = await storeFor(backend, root);
      const path = await gitCheckout(join(root, 'notes'));
      const loser: Store = {
        ...store,
        createCodebase: async input => {
          await registerInStore(store, path);
          return store.createCodebase(input);
        },
      };

      await expect(registerFolderInStore(loser, path)).rejects.toThrow('registered as a repo');
      expect(await rowsAt(store, path)).toBe(1);
    }
  );

  test("a failed second lookup surfaces the registration's own error", async () => {
    const root = await makeHome();
    const path = await folder(root);
    let lookups = 0;
    const store: Store = {
      ...codebases,
      // The first two lookups find nothing; the one after the failure fails itself.
      findCodebaseByDefaultCwd: async cwd => {
        lookups += 1;
        if (lookups > 2) throw new Error('lookup unavailable');
        return codebases.findCodebaseByDefaultCwd(cwd);
      },
      createCodebase: async () => {
        throw new Error('insert refused');
      },
    };

    await expect(registerFolderInStore(store, path)).rejects.toThrow('insert refused');
    expect(lookups).toBe(3);
  });

  test('parallel first registrations all return the one project', async () => {
    const root = await makeHome();
    const store = await storeFor('sql', root);
    const path = await folder(root);

    const results = await Promise.all(
      Array.from({ length: 8 }, () => registerFolderInStore(store, path))
    );

    expect(new Set(results.map(result => result.codebaseId)).size).toBe(1);
    expect(results.filter(result => !result.alreadyExisted)).toHaveLength(1);
    expect(await rowsAt(store, path)).toBe(1);
    // One storage root: no loser created one under a second name.
    const folderRoots = dirname(getFolderProjectRoot(slugifyFolderName('notes')));
    expect(await fsPromises.readdir(folderRoots)).toEqual(['notes']);
  });
});

/** A bare repository with one commit of files; its URL names the project `acme/api`. */
async function bareRemote(root: string): Promise<string> {
  const seed = await gitCheckout(join(root, 'seed'));
  for (let n = 0; n < 50; n++) await writeFile(join(seed, `file-${n}.txt`), `content ${n}\n`);
  execFileSync('git', ['-C', seed, 'add', '-A']);
  commitEmpty(seed);
  const bare = join(root, 'srv', 'acme', 'api.git');
  execFileSync('git', ['clone', '-q', '--bare', seed, bare]);
  return pathToFileURL(bare).href;
}

// The same race for a repository URL: every caller clones, and one clone becomes the checkout.
describe('concurrent first clones of one remote', () => {
  test.each(['sql', 'file'] as const)(
    'parallel first clones all return the one project (%s)',
    async backend => {
      const root = await makeHome();
      const store = await storeFor(backend, root);
      const url = await bareRemote(root);

      const results = await Promise.all(
        Array.from({ length: 8 }, () => cloneRepository(store, url))
      );

      expect(new Set(results.map(result => result.codebaseId)).size).toBe(1);
      expect(results.filter(result => !result.alreadyExisted)).toHaveLength(1);
      const source = getProjectSourcePath('acme', 'api');
      expect(await store.listCodebaseClaims()).toMatchObject([
        { repository_url: url, default_cwd: source },
      ]);
      execFileSync('git', ['-C', source, 'fsck'], { stdio: 'pipe' });
      // One storage root, holding no loser's clone.
      expect(await fsPromises.readdir(dirname(dirname(source)))).toEqual(['api']);
      expect((await fsPromises.readdir(dirname(source))).sort()).toEqual([
        'artifacts',
        'logs',
        'source',
        'worktrees',
      ]);
    },
    // Eight clones, each a chain of git processes, are slow to start on Windows.
    30_000
  );

  test('a loser that chose a base branch is refused, as on any registered project', async () => {
    const root = await makeHome();
    const url = await bareRemote(root);
    const branch = execFileSync('git', ['-C', join(root, 'seed'), 'branch', '--show-current'], {
      encoding: 'utf8',
    }).trim();
    const loser: IWorkflowHostStore['codebases'] = {
      ...codebases,
      createCodebase: async (input, options) => {
        await cloneRepository(codebases, url);
        return codebases.createCodebase(input, options);
      },
    };

    await expect(cloneRepository(loser, url, { baseBranch: branch })).rejects.toThrow(
      'baseBranch applies only to initial registration'
    );
    expect(await listCodebaseClaims()).toHaveLength(1);
  });

  test.each(['checkout', 'link'] as const)(
    'a source path occupied by an unregistered %s refuses the clone and stays untouched',
    async occupant => {
      const root = await makeHome();
      const url = await bareRemote(root);
      const source = getProjectSourcePath('acme', 'api');
      // Windows removes a junction like an empty directory; its target stays untouched.
      if (occupant === 'link' && process.platform === 'win32') return;
      const held = occupant === 'checkout' ? source : join(root, 'other');
      await gitCheckout(held);
      await writeFile(join(held, 'operator-work.txt'), 'keep my work');
      if (occupant === 'link') {
        await mkdir(dirname(source), { recursive: true });
        await symlink(held, source, 'dir');
      }

      await expect(cloneRepository(codebases, url)).rejects.toThrow(source);

      expect(await readFile(join(source, 'operator-work.txt'), 'utf8')).toBe('keep my work');
      expect(await listCodebaseClaims()).toHaveLength(0);
      expect(await fsPromises.readdir(dirname(source))).not.toContainEqual(
        expect.stringContaining('.cloning-')
      );
    }
  );
});

// Adding a registered project again after its managed checkout was deleted.
describe('cloning a registered project again', () => {
  type Store = IWorkflowHostStore['codebases'];

  /** `acme/api` cloned from a bare remote, with operator files beside a `source/` now deleted. */
  async function deletedCheckout(backend: 'sql' | 'file') {
    const root = await makeHome();
    const store = await storeFor(backend, root);
    const url = await bareRemote(root);
    const { codebaseId, defaultCwd: source } = await cloneRepository(store, url);
    const storage = dirname(source);
    for (const dir of ['artifacts', 'logs', 'worktrees'])
      await writeFile(join(storage, dir, 'kept.txt'), 'keep my work');
    await rm(source, { recursive: true });
    return { root, store, url, codebaseId, source, storage };
  }

  function expectCompleteCheckout(source: string): void {
    const read = (...args: string[]) =>
      execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' }).trim();
    expect(read('rev-parse', 'HEAD')).toMatch(/^[0-9a-f]{40}$/);
    // A tracked file that is not there yet would show as deleted.
    expect(read('status', '--porcelain')).toBe('');
    expect(read('ls-files').split('\n')).toHaveLength(50);
  }

  async function expectNoPrivateClone(storage: string): Promise<void> {
    expect((await fsPromises.readdir(storage)).filter(name => name.includes('.cloning-'))).toEqual(
      []
    );
  }

  test.each(['sql', 'file'] as const)(
    'parallel adds each return the project once its checkout is complete (%s)',
    async backend => {
      const { store, url, codebaseId, source, storage } = await deletedCheckout(backend);
      const before = await store.listCodebaseClaims();

      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          cloneRepository(store, url).then(result => {
            expectCompleteCheckout(source);
            return result;
          })
        )
      );

      for (const result of results)
        expect(result).toMatchObject({ codebaseId, defaultCwd: source, alreadyExisted: true });
      expect(await store.listCodebaseClaims()).toMatchObject(
        before.map(({ id, name, default_cwd, storage_key }) => ({
          id,
          name,
          default_cwd,
          storage_key,
        }))
      );
      for (const dir of ['artifacts', 'logs', 'worktrees'])
        expect(await readFile(join(storage, dir, 'kept.txt'), 'utf8')).toBe('keep my work');
      await expectNoPrivateClone(storage);
    },
    // Eight clones, each a chain of git processes, are slow to start on Windows.
    30_000
  );

  test.each(['sql', 'file'] as const)(
    'an unfinished clone is never at source/, and one left by a kill is not taken for it (%s)',
    async backend => {
      const { store, url, codebaseId, source, storage } = await deletedCheckout(backend);
      // What a clone killed midway leaves.
      await gitCheckout(join(storage, '.source.cloning-dead'));
      const realClone = git.cloneRepository;
      const clone = spyOn(git, 'cloneRepository').mockImplementation(async (...args) => {
        expect(args[1]).not.toBe(git.toRepoPath(source));
        const result = await realClone(...args);
        await expect(access(join(source, '.git'))).rejects.toMatchObject({ code: 'ENOENT' });
        return result;
      });
      try {
        expect(await cloneRepository(store, url)).toMatchObject({ codebaseId, defaultCwd: source });
        expect(clone).toHaveBeenCalledTimes(1);
      } finally {
        clone.mockRestore();
      }
      expectCompleteCheckout(source);
    }
  );

  test.each(['sql', 'file'] as const)(
    "a clone that fails reports git's failure, and the next add succeeds (%s)",
    async backend => {
      const { root, store, url, codebaseId, source, storage } = await deletedCheckout(backend);
      const bare = join(root, 'srv', 'acme', 'api.git');
      await fsPromises.rename(bare, `${bare}.away`);

      await expect(cloneRepository(store, url)).rejects.toThrow('Failed to clone repository');
      await expectNoPrivateClone(storage);

      await fsPromises.rename(`${bare}.away`, bare);
      expect(await cloneRepository(store, url)).toMatchObject({ codebaseId, defaultCwd: source });
      expectCompleteCheckout(source);
    }
  );

  /** A store where `change` commits after the clone finished and before it is placed. */
  function changedAfterClone(store: Store, change: () => Promise<unknown>): Store {
    let locks = 0;
    return {
      ...store,
      withRegistrationLock: async work => {
        // The first lock makes the storage directories, before the clone.
        if (++locks === 2) await change();
        return store.withRegistrationLock(work);
      },
    };
  }

  test.each(['removed', 'moved', 'repointed'] as const)(
    'a project %s while its checkout is cloned gets no checkout',
    async change => {
      const { root, store, url, codebaseId, source, storage } = await deletedCheckout('sql');
      const project = { id: codebaseId, name: 'acme/api' };
      const racing = changedAfterClone(store, () =>
        change === 'removed'
          ? codebases.deleteCodebase(codebaseId)
          : store.updateCodebase(
              project,
              change === 'moved'
                ? { default_cwd: join(root, 'elsewhere') }
                : { repository_url: 'https://github.com/acme/other.git' }
            )
      );

      await expect(cloneRepository(racing, url)).rejects.toThrow('the clone was not used');

      expect(await fsPromises.readdir(source)).toEqual([]);
      await expectNoPrivateClone(storage);
    }
  );

  test.each([
    { backend: 'sql', when: 'before the add' },
    { backend: 'file', when: 'during the clone' },
  ] as const)(
    'a source/ that something else fills $when is refused and stays untouched ($backend)',
    async ({ backend, when }) => {
      const { store, url, source, storage } = await deletedCheckout(backend);
      const fill = async (): Promise<void> => {
        await mkdir(source, { recursive: true });
        await writeFile(join(source, 'operator-work.txt'), 'keep my work');
      };
      if (when === 'before the add') await fill();

      await expect(
        cloneRepository(when === 'before the add' ? store : changedAfterClone(store, fill), url)
      ).rejects.toThrow(`Cannot verify checkout ownership at ${source}`);

      expect(await fsPromises.readdir(source)).toEqual(['operator-work.txt']);
      expect(await readFile(join(source, 'operator-work.txt'), 'utf8')).toBe('keep my work');
      await expectNoPrivateClone(storage);
    }
  );

  test('a placement PostgreSQL runs again after a conflict moves the checkout once', async () => {
    const { store, url, codebaseId, source, storage } = await deletedCheckout('sql');
    const repeating: Store = {
      ...store,
      withRegistrationLock: async work => {
        await store.withRegistrationLock(work);
        return store.withRegistrationLock(work);
      },
    };

    expect(await cloneRepository(repeating, url)).toMatchObject({ codebaseId });

    expectCompleteCheckout(source);
    await expectNoPrivateClone(storage);
  });

  test('a renamed project is cloned again where its storage key puts it', async () => {
    const { store, url, codebaseId, source } = await deletedCheckout('sql');
    await codebases.renameCodebase(codebaseId, 'team/renamed');

    expect(await cloneRepository(store, url)).toMatchObject({
      codebaseId,
      name: 'team/renamed',
      defaultCwd: source,
    });
    expectCompleteCheckout(source);
    await expect(access(getProjectSourcePath('team', 'renamed'))).rejects.toThrow();
  });
});

describe('removing a project', () => {
  const remove = async (codebaseId: string, options: { force?: boolean }) => {
    const project = await getCodebase(codebaseId);
    if (!project) throw new Error(`codebase ${codebaseId} missing`);
    const removal = await deleteProject(project, options);
    expect(await getCodebase(codebaseId)).toBeNull();
    return removal;
  };
  const note = async (directory: string): Promise<string> => {
    await mkdir(directory, { recursive: true });
    const file = join(directory, 'note.md');
    await writeFile(file, 'keep');
    return file;
  };
  /** A project cloned from a URL that Git reads from a local repository. */
  const addByUrl = async (root: string, url = 'https://github.com/acme/widget.git') => {
    const upstream = join(root, 'upstream');
    if (!existsSync(upstream)) commitEmpty(await gitCheckout(upstream));
    return withIsolatedGitConfig(root, async () => {
      execFileSync('git', [
        'config',
        '--global',
        `url.${pathToFileURL(upstream).href}.insteadOf`,
        url,
      ]);
      return cloneRepository(codebases, url);
    });
  };

  test.each([{ force: false }, { force: true }])(
    'keeps a folder and a repository registered in place inside the workspaces ($force)',
    async options => {
      const root = await makeHome();
      const mine = join(root, '.archon', 'workspaces', 'mine');

      const folderFile = await note(join(mine, 'notes'));
      const folder = await registerFolder(dirname(folderFile));
      expect(await remove(folder.codebaseId, options)).toEqual({
        keptCheckout: dirname(folderFile),
        keptStorage: getFolderProjectRoot('notes'),
      });
      expect(await readFile(folderFile, 'utf8')).toBe('keep');

      const repo = await gitCheckout(join(mine, 'repo'));
      const untracked = await note(repo);
      const repository = await registerRepository(repo);
      expect(await remove(repository.codebaseId, options)).toEqual({
        keptCheckout: repo,
        keptStorage: getProjectRoot('_local', 'repo'),
      });
      expect(await readFile(untracked, 'utf8')).toBe('keep');
      await access(join(repo, '.git'));
    }
  );

  test("keeps a folder registered inside another project's clone", async () => {
    const root = await makeHome();
    const clone = await addByUrl(root);
    const file = await note(join(clone.defaultCwd, 'docs'));
    const folder = await registerFolder(dirname(file));
    await remove(folder.codebaseId, {});
    expect(await readFile(file, 'utf8')).toBe('keep');
    expect(await getCodebase(clone.codebaseId)).not.toBeNull();
  });

  test('deletes the clone of a project added by URL', async () => {
    const root = await makeHome();
    const clone = await addByUrl(root);
    expect(clone.defaultCwd).toBe(getProjectSourcePath('acme', 'widget'));
    await access(join(clone.defaultCwd, '.git'));
    expect(await remove(clone.codebaseId, {})).toEqual({
      keptStorage: getProjectRoot('acme', 'widget'),
    });
    await expect(access(clone.defaultCwd)).rejects.toThrow('ENOENT');
  });

  // The storage key of these clones does not name the directory they are in.
  test.each([
    ['https://dev.azure.com/org/proj/_git/My%20Service', '_git', 'My%20Service'],
    ['https://git.sr.ht/~sircmpwn/scdoc', '~sircmpwn', 'scdoc'],
  ])(
    'deletes the clone of %s, also once renamed, and clones it again',
    async (url, owner, repo) => {
      const root = await makeHome();
      const source = getProjectSourcePath(owner, repo);
      for (const rename of [false, true]) {
        const clone = await addByUrl(root, url);
        expect(clone).toMatchObject({ defaultCwd: source, alreadyExisted: false });
        if (rename) await codebases.renameCodebase(clone.codebaseId, 'service');
        // A clone that went missing is made again where it was.
        await rm(source, { recursive: true });
        expect(await addByUrl(root, url)).toMatchObject({
          defaultCwd: source,
          alreadyExisted: true,
        });
        await access(join(source, '.git'));
        await remove(clone.codebaseId, {});
        await expect(access(source)).rejects.toThrow('ENOENT');
      }
    }
  );

  /** A project registered by path whose repository has one worktree Archon recorded. */
  const withWorktree = async (root: string) => {
    const repo = await gitCheckout(join(root, 'repo'));
    await writeFile(join(repo, '.gitignore'), 'cache/\n');
    execFileSync('git', ['-C', repo, 'add', '.gitignore']);
    commitEmpty(repo);
    const { codebaseId } = await registerRepository(repo);
    const worktree = join(root, 'worktree');
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'task', worktree]);
    await createEnvironment({
      codebase_id: codebaseId,
      workflow_type: 'task',
      workflow_id: 'task',
      working_path: worktree,
      branch_name: git.toBranchName('task'),
    });
    return { repo, worktree, codebaseId };
  };

  test('removes a project whose own folder is gone, and names the worktree folder it keeps', async () => {
    const root = await makeHome();
    const { repo, worktree, codebaseId } = await withWorktree(root);
    const file = await note(worktree);
    await fsPromises.rename(repo, `${repo}.away`);
    expect(await remove(codebaseId, {})).toEqual({
      keptStorage: getProjectRoot('_local', 'repo'),
      keptWorktrees: { reason: expect.any(String), paths: [worktree] },
    });
    expect(await readFile(file, 'utf8')).toBe('keep');
  });

  test('a removed project can be added again from another checkout, with its artifacts in place', async () => {
    const root = await makeHome();
    const url = 'https://github.com/acme/widget.git';
    const first = await gitCheckout(join(root, 'a', 'widget'), url);
    const storage = getProjectRoot('acme', 'widget');
    const { codebaseId } = await registerRepository(first);
    const artifact = await note(join(storage, 'artifacts'));
    expect(await remove(codebaseId, {})).toEqual({ keptCheckout: first, keptStorage: storage });
    await access(join(first, '.git'));

    const second = await registerRepository(await gitCheckout(join(root, 'b', 'widget'), url));
    expect(second).toMatchObject({ name: 'acme/widget', alreadyExisted: false });
    await remove(second.codebaseId, {});
    expect(await addByUrl(root, url)).toMatchObject({ name: 'acme/widget', alreadyExisted: false });
    expect(await readFile(artifact, 'utf8')).toBe('keep');
  });

  // The layout of webhook clones in v0.3.12 and earlier: the link is inside the checkout it names.
  test('a kept checkout that is the storage folder itself loses only the source link', async () => {
    const root = await makeHome();
    const url = 'https://github.com/acme/widget.git';
    const checkout = await gitCheckout(getProjectRoot('acme', 'widget'), url);
    const file = await note(checkout);
    const { codebaseId } = await registerRepository(checkout);
    expect((await fsPromises.lstat(join(checkout, 'source'))).isSymbolicLink()).toBe(true);
    await remove(codebaseId, {});
    expect(await fsPromises.readdir(checkout)).not.toContain('source');
    await access(join(checkout, '.git'));
    expect(await readFile(file, 'utf8')).toBe('keep');
    expect(await addByUrl(root, url)).toMatchObject({ alreadyExisted: false });
  });

  // Windows deletes a file in a read-only folder, and so does root.
  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'removes a worktree that holds a read-only folder in one call',
    async () => {
      const { worktree, codebaseId } = await withWorktree(await makeHome());
      const locked = dirname(await note(join(worktree, 'cache', 'mod')));
      await fsPromises.chmod(locked, 0o555);
      await remove(codebaseId, {});
      expect(existsSync(worktree)).toBe(false);
    }
  );

  test('refuses a worktree folder Git no longer lists, and goes on once it is deleted', async () => {
    const { repo, worktree, codebaseId } = await withWorktree(await makeHome());
    // What a removal by an older version that stopped partway left.
    execFileSync('git', ['-C', repo, 'worktree', 'remove', worktree]);
    const file = await note(worktree);
    for (const force of [false, true]) {
      const refusal = await remove(codebaseId, { force }).catch((error: unknown) => String(error));
      expect(refusal).toContain(worktree);
      expect(refusal).not.toContain('Nothing was removed');
    }
    expect(await readFile(file, 'utf8')).toBe('keep');
    await rm(worktree, { recursive: true });
    await remove(codebaseId, {});
  });
});

describe('clone sources the remote parser does not read', () => {
  test('a relative path clones into its parent and base name', async () => {
    const root = await makeHome();
    execFileSync('git', ['init', '-q', '--bare', join(root, 'mirrors', 'app.git')]);
    const store = (await createFileWorkflowHost(join(root, 'store'))).records.codebases;
    const cwd = process.cwd();
    process.chdir(root);
    try {
      const result = await cloneRepository(store, 'mirrors/app.git');
      expect(result.defaultCwd).toBe(getProjectSourcePath('mirrors', 'app'));
      await access(join(result.defaultCwd, '.git'));
    } finally {
      process.chdir(cwd);
    }
  });

  test('a checkout whose remote is a local path registers under its directory name', async () => {
    const root = await makeHome();
    const store = (await createFileWorkflowHost(join(root, 'store'))).records.codebases;
    const upstream = join(root, 'srv', 'git', 'app.git');
    execFileSync('git', ['init', '-q', '--bare', upstream]);
    const checkout = await gitCheckout(join(root, 'checkout'), upstream);
    expect((await registerInStore(store, checkout)).name).toBe('checkout');
  });
});
