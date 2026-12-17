import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { spawnSync } from 'child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { projectKeyForCodebase } from '@archon/paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import { clearConfigCache } from '@archon/core/config/config-loader';
import { clearPlatformPolicies, setPlatformPolicies } from '@archon/core/platforms/registry';
import type { Codebase } from '@archon/core/schemas/codebase';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import * as projectDelete from '@archon/core/operations/project-delete';
import { PROJECT_REMOVAL_REFUSAL_CASES } from '@archon/core/test/project-removal-refusals';
import { captureCli } from '../test-support/command';
import { projectCommand, projectConfigCommand, projectListCommand } from './project';

function codebase(overrides: Partial<Codebase> & Pick<Codebase, 'id' | 'name' | 'kind'>): Codebase {
  return {
    repository_url: null,
    default_cwd: `/repos/${overrides.id}`,
    default_branch: null,
    ai_assistant_type: null,
    commands: {},
    created_at: new Date('2026-10-01T00:00:00.000Z'),
    updated_at: new Date('2026-10-01T00:00:00.000Z'),
    ...overrides,
  };
}

const ROWS = [
  codebase({ id: 'cb-repo', name: 'acme/widget', kind: 'repo' }),
  codebase({ id: 'cb-folder', name: 'notes', kind: 'folder' }),
];

describe('projectListCommand', () => {
  let logs: string[];
  let stdout: string[];
  let logSpy: ReturnType<typeof spyOn>;
  let stdoutSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    logs = [];
    stdout = [];
    logSpy = spyOn(console, 'log').mockImplementation((line: string) => logs.push(line));
    stdoutSpy = spyOn(process.stdout, 'write').mockImplementation(((
      chunk: string,
      callback?: () => void
    ) => {
      stdout.push(chunk);
      callback?.();
      return true;
    }) as typeof process.stdout.write);
  });

  afterEach(() => {
    logSpy.mockRestore();
    stdoutSpy.mockRestore();
  });

  it('emits each row with its project key', async () => {
    expect(await projectListCommand({ listCodebases: async () => ROWS }, { json: true })).toBe(0);

    const { projects } = JSON.parse(stdout.join('')) as { projects: Record<string, unknown>[] };
    expect(projects).toEqual(
      ROWS.map(row => ({
        ...JSON.parse(JSON.stringify(row)),
        key: projectKeyForCodebase(row, row.default_cwd),
      }))
    );
  });

  it('shows a project address without its credential', async () => {
    const repository_url = 'https://user:synthetic-secret@git.example/acme/app';
    const row = codebase({ id: 'cb', name: 'acme/app', kind: 'repo', repository_url });
    await projectListCommand({ listCodebases: async () => [row] }, { json: true });
    const { projects } = JSON.parse(stdout.join('')) as { projects: Codebase[] };
    expect(projects[0]?.repository_url).toBe('https://***@git.example/acme/app');
  });

  it('prints one line per project, or says none are registered', async () => {
    await projectListCommand({ listCodebases: async () => ROWS }, {});
    expect(logs).toHaveLength(3);
    expect(logs[1]).toContain('cb-repo\trepo\tacme/widget');
    expect(logs[2]).toContain('cb-folder\tfolder\tnotes');

    logs = [];
    await projectListCommand({ listCodebases: async () => [] }, {});
    expect(logs).toEqual(['No projects registered.']);
  });

  it('refuses an unknown subcommand or a config without a project before opening the store', async () => {
    for (const args of [['show'], ['config'], ['config', 'a', 'b']]) {
      stdout = [];
      expect(await projectCommand(args, { json: true })).toBe(1);
      expect(JSON.parse(stdout.join(''))).toEqual({
        ok: false,
        error: 'Usage: archon project list|config <id|name> [--json]',
      });
    }
  });
});

describe('projectConfigCommand', () => {
  const trackTempRoot = trackTempRoots();
  const ENV_SECRET = 'env-secret-sentinel-7f3a';
  const PATH_SECRET = '/assistant-path-sentinel-9c1e';
  const savedHome = process.env.ARCHON_HOME;
  let home: string;
  let project: string;
  let rows: Codebase[];
  let stdout: string[];
  let stdoutSpy: ReturnType<typeof spyOn>;

  registerBuiltinProviders();

  function store(): Parameters<typeof projectConfigCommand>[0] {
    return {
      listCodebaseClaims: async () => rows,
      getCodebase: async id => rows.find(row => row.id === id) ?? null,
    };
  }

  function files(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const root of [home, project])
      for (const entry of readdirSync(root, { recursive: true, withFileTypes: true }))
        if (entry.isFile()) {
          const path = join(entry.parentPath, entry.name);
          out[path] = readFileSync(path, 'utf8');
        }
    return out;
  }

  beforeEach(() => {
    setPlatformPolicies([]);
    clearConfigCache();
    home = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-home-')));
    project = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-project-')));
    process.env.ARCHON_HOME = home;
    writeFileSync(
      join(home, 'config.yaml'),
      "aliases:\n  '@planner': { provider: claude, model: haiku }\n  '@reviewer': { provider: claude, model: sonnet }\n"
    );
    mkdirSync(join(project, '.archon'));
    writeFileSync(
      join(project, '.archon', 'config.yaml'),
      `aliases:\n  '@planner': { provider: claude, model: opus }\nassistants:\n  codex:\n    additionalDirectories: ['${PATH_SECRET}']\nenv:\n  FORGE_SOURCE: gh\n  SECRET_TOKEN: ${ENV_SECRET}\n`
    );
    rows = [codebase({ id: 'cb-repo', name: 'acme/widget', kind: 'repo', default_cwd: project })];
    stdout = [];
    stdoutSpy = spyOn(process.stdout, 'write').mockImplementation(((
      chunk: string,
      callback?: () => void
    ) => {
      stdout.push(chunk);
      callback?.();
      return true;
    }) as typeof process.stdout.write);
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    if (savedHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = savedHome;
    clearConfigCache();
    clearPlatformPolicies();
  });

  it("prints the project's merged config with env key names only, and writes nothing", async () => {
    const before = files();
    expect(await projectConfigCommand(store(), 'cb-repo', { json: true })).toBe(0);
    const text = stdout.join('');
    const view = JSON.parse(text) as {
      project: unknown;
      config: { aliases: unknown };
      envKeys: string[];
    };
    expect(view.project).toEqual({ id: 'cb-repo', name: 'acme/widget' });
    expect(view.config.aliases).toEqual({
      '@planner': { provider: 'claude', model: 'opus' },
      '@reviewer': { provider: 'claude', model: 'sonnet' },
    });
    expect(view.envKeys).toEqual(['FORGE_SOURCE', 'SECRET_TOKEN']);
    expect(text).not.toContain(ENV_SECRET);
    expect(text).not.toContain(PATH_SECRET);
    expect(files()).toEqual(before);
  });

  it('finds a project by exact name and prints YAML without --json', async () => {
    expect(await projectConfigCommand(store(), 'acme/widget', {})).toBe(0);
    const view = Bun.YAML.parse(stdout.join('')) as { project: { id: string }; envKeys: string[] };
    expect(view.project.id).toBe('cb-repo');
    expect(view.envKeys).toEqual(['FORGE_SOURCE', 'SECRET_TOKEN']);
    expect(stdout.join('')).not.toContain(ENV_SECRET);
    expect(stdout.join('')).not.toContain(PATH_SECRET);
  });

  it('does not create a missing global config', async () => {
    rmSync(join(home, 'config.yaml'));
    expect(await projectConfigCommand(store(), 'cb-repo', { json: true })).toBe(0);
    expect(readdirSync(home)).toEqual([]);
  });

  it('refuses an ambiguous name and an unknown project', async () => {
    rows.push(codebase({ id: 'cb-other', name: 'acme/widget', kind: 'repo' }));
    expect(await projectConfigCommand(store(), 'acme/widget', { json: true })).toBe(1);
    expect(JSON.parse(stdout.join('')).error).toContain('cb-repo, cb-other');

    stdout = [];
    expect(await projectConfigCommand(store(), 'nope', { json: true })).toBe(1);
    expect(JSON.parse(stdout.join('')).error).toContain('archon project list');
  });
});

describe('archon project add, rename, set and remove through the CLI', () => {
  const trackTempRoot = trackTempRoots();

  function git(cwd: string, args: string[]): void {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 10_000 });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  }

  /** A checkout whose origin has `main` and `release`. */
  function repoWithRemote(): string {
    const root = trackTempRoot(realpathSync(mkdtempSync(join(tmpdir(), 'archon-project-set-'))));
    const repo = join(root, 'repo');
    mkdirSync(repo);
    git(root, ['init', '-q', '--bare', '-b', 'main', 'origin.git']);
    git(repo, ['init', '-qb', 'main']);
    writeFileSync(join(repo, 'file.txt'), 'x\n');
    git(repo, ['add', '.']);
    git(repo, ['-c', 'user.name=F', '-c', 'user.email=f@example.test', 'commit', '-qm', 'init']);
    git(repo, ['remote', 'add', 'origin', join(root, 'origin.git')]);
    git(repo, ['push', '-q', 'origin', 'main', 'main:release']);
    return repo;
  }

  function cliIn(home: string) {
    return async (...args: string[]) => {
      const result = await captureCli([...args, '--json', '--cwd', tmpdir()], {
        ARCHON_HOME: home,
        DATABASE_URL: '',
      });
      return { status: result.status, body: JSON.parse(result.stdout || result.stderr) };
    };
  }

  for (const store of ['database', 'files'] as const) {
    it(`sets, refuses and clears a base branch on the ${store} store`, async () => {
      const repo = repoWithRemote();
      const home = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-home-')));
      if (store === 'files') writeFileSync(join(home, 'config.yaml'), 'store: files\n');
      const cli = cliIn(home);
      const added = await cli('project', 'add', '--path', repo);
      expect(added.status, JSON.stringify(added.body)).toBe(0);
      const id = (added.body as { project: Codebase }).project.id;
      const stored = async () =>
        ((await cli('project', 'list')).body as { projects: Codebase[] }).projects[0]
          ?.default_branch;

      const set = await cli('project', 'set', '--project', id, '--base-branch', 'release');
      expect(set).toEqual({
        status: 0,
        body: { ok: true, project: { id, name: expect.any(String) }, baseBranch: 'release' },
      });
      expect(await stored()).toBe('release');

      const missing = await cli('project', 'set', '--project', id, '--base-branch', 'gone');
      expect(missing.status).toBe(2);
      expect(missing.body).toMatchObject({ ok: false, refusal: { code: 'base_branch_not_found' } });
      expect(await stored()).toBe('release');

      const cleared = await cli('project', 'set', '--project', id, '--clear-base-branch');
      expect(cleared.status, JSON.stringify(cleared.body)).toBe(0);
      expect(await stored()).toBeNull();
    });
  }

  it('removes a project on the database store, forcing only with --force', async () => {
    const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-remove-folder-')));
    const home = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-home-')));
    const cli = cliIn(home);
    const added = await cli('project', 'add', '--path', dir, '--folder');
    expect(added.status, JSON.stringify(added.body)).toBe(0);
    const id = (added.body as { project: Codebase }).project.id;

    // The flag reaches deleteProject as `force`; a refusal exits 2 with its code.
    const remove = spyOn(projectDelete, 'deleteProject').mockRejectedValueOnce(
      PROJECT_REMOVAL_REFUSAL_CASES.checkouts_held()
    );
    try {
      const refused = await cli('project', 'remove', '--project', id);
      expect(refused.status).toBe(2);
      expect(refused.body).toMatchObject({ ok: false, refusal: { code: 'checkouts_held' } });
      // The spy calls the real deleteProject once its one refusal is spent.
      const removed = await cli('project', 'remove', '--project', id, '--force');
      expect(removed).toEqual({
        status: 0,
        body: { ok: true, removed: { id, name: expect.any(String) } },
      });
      expect(remove.mock.calls.map(([, options]) => options)).toEqual([
        { force: false },
        { force: true },
      ]);
    } finally {
      remove.mockRestore();
    }
    expect((await cli('project', 'list')).body).toEqual({ projects: [] });
  });

  it('resolves a relative --path, including ., against the working directory', async () => {
    const dir = trackTempRoot(realpathSync(mkdtempSync(join(tmpdir(), 'archon-add-relative-'))));
    mkdirSync(join(dir, 'notes'));
    const home = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-home-')));
    const add = async (path: string) => {
      const result = await captureCli(
        ['project', 'add', '--path', path, '--folder', '--json', '--cwd', dir],
        { ARCHON_HOME: home, DATABASE_URL: '' }
      );
      return { status: result.status, body: JSON.parse(result.stdout || result.stderr) };
    };
    expect(await add('notes')).toMatchObject({
      status: 0,
      body: { ok: true, registered: true, project: { path: join(dir, 'notes') } },
    });
    expect(await add('.')).toMatchObject({
      status: 0,
      body: { ok: true, registered: true, project: { path: dir } },
    });
  });

  it('takes the directory as --path, never as a positional', async () => {
    const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-add-positional-')));
    const home = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-home-')));
    const added = await cliIn(home)('project', 'add', dir, '--folder');
    expect(added.status).toBe(1);
    expect(
      ((await cliIn(home)('project', 'list')).body as { projects: unknown[] }).projects
    ).toEqual([]);
  });

  it('refuses rename, move and removal on the file store, which they cannot read, and keeps the project', async () => {
    const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-remove-folder-')));
    const home = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-home-')));
    writeFileSync(join(home, 'config.yaml'), 'store: files\n');
    const cli = cliIn(home);
    const added = await cli('project', 'add', '--path', dir, '--folder');
    expect(added.status, JSON.stringify(added.body)).toBe(0);
    const removed = await cli(
      'project',
      'remove',
      '--project',
      (added.body as { project: Codebase }).project.id
    );
    expect(removed.status).toBe(1);
    expect(JSON.stringify(removed.body)).toContain('files');
    const renamed = await cli(
      'project',
      'rename',
      '--project',
      (added.body as { project: Codebase }).project.id,
      '--name',
      'renamed'
    );
    expect(renamed.status).toBe(1);
    expect(JSON.stringify(renamed.body)).toContain('files');
    const moved = await cli(
      'project',
      'move',
      '--project',
      (added.body as { project: Codebase }).project.id,
      '--path',
      home
    );
    expect(moved.status).toBe(1);
    expect(JSON.stringify(moved.body)).toContain('files');
    expect(((await cli('project', 'list')).body as { projects: unknown[] }).projects).toHaveLength(
      1
    );
    expect(readdirSync(dir)).toEqual([]);
  });
});
