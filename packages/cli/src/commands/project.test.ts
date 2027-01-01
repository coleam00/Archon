import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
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
import { answered } from '../test-support/answered';
import * as dataFile from '../utils/data-file';
import { projectCommand, projectConfigCommand } from './project';
import { WrongUse } from '../utils/wrong-use';
import { PROJECT_OPERATION_TEXT } from './project-operation-text';
import { operationTextStore } from '../test-support/operation-text-store';

const NO_STORE = operationTextStore();

function codebase(overrides: Partial<Codebase> & Pick<Codebase, 'id' | 'name' | 'kind'>): Codebase {
  return {
    repository_url: null,
    default_cwd: `/repos/${overrides.id}`,
    storage_key: null,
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

describe('archon project list', () => {
  it('prints one line per project, or says none are registered', async () => {
    const rows = ROWS.map(row => ({
      id: row.id,
      name: row.name,
      kind: row.kind,
      key: projectKeyForCodebase(row, row.default_cwd),
      path: row.default_cwd,
      baseBranch: null,
    }));
    const text = await PROJECT_OPERATION_TEXT.projectList.text({ projects: rows }, NO_STORE);
    const lines = text.split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toBe(`cb-repo\trepo\tacme/widget\t${rows[0]?.key}\t/repos/cb-repo`);
    expect(lines[2]).toStartWith('cb-folder\tfolder\tnotes\t');
    expect(await PROJECT_OPERATION_TEXT.projectList.text({ projects: [] }, NO_STORE)).toBe(
      'No projects registered.'
    );
  });

  it('names, after the table, the project that stands for the remote of a second checkout', async () => {
    const row = { kind: 'repo' as const, key: null, baseBranch: null };
    const web = { id: 'cb-1', name: 'acme/web' };
    const text = await PROJECT_OPERATION_TEXT.projectList.text(
      {
        projects: [
          { ...row, ...web, path: '/web' },
          { ...row, id: 'cb-2', name: 'acme/web-2', path: '/web-2', duplicateOf: web },
        ],
      },
      NO_STORE
    );
    expect(text.split('\n').slice(3)).toEqual([
      '',
      'acme/web-2 is a second checkout of the repository acme/web stands for.',
    ]);
  });

  it('prints a row it cannot use in the table, and its problem after the table', async () => {
    const row = { id: 'cb-old', name: 'old', kind: 'folder' as const, key: '_folder/old' };
    const message = 'Project "old" has a stored default_cwd that is not absolute: rel.';
    const problem = { kind: 'relative_path' as const, message };
    const text = await PROJECT_OPERATION_TEXT.projectList.text(
      { projects: [{ ...row, path: 'rel', baseBranch: null, problem }] },
      NO_STORE
    );
    expect(text.split('\n')).toEqual([
      'ID\tKIND\tNAME\tKEY\tPATH',
      'cb-old\tfolder\told\t_folder/old\trel',
      '',
      message,
    ]);
  });

  it('refuses a config without exactly one project before opening the store', async () => {
    for (const args of [[], ['a', 'b']])
      await expect(projectCommand(args, { json: true })).rejects.toBeInstanceOf(WrongUse);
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
    rows = [
      codebase({
        id: 'cb-repo',
        name: 'acme/widget',
        kind: 'repo',
        default_cwd: project,
        storage_key: null,
      }),
    ];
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

  it('finds a renamed project by its key', async () => {
    rows = [{ ...rows[0]!, name: 'shop', storage_key: 'acme/app' }];
    expect(await projectConfigCommand(store(), 'acme/app', { json: true })).toBe(0);
    expect(JSON.parse(stdout.join('')).project).toEqual({ id: 'cb-repo', name: 'shop' });
  });

  it("refuses a name that is another project's key, and an unknown project, with exit 2", async () => {
    rows.push(codebase({ id: 'cb-other', name: 'shop', kind: 'repo', storage_key: 'acme/widget' }));
    expect(await answered(projectConfigCommand(store(), 'acme/widget', { json: true }))).toBe(2);
    expect(JSON.parse(stdout.join(''))).toEqual({
      ok: false,
      refusal: {
        code: 'project_ambiguous',
        message: expect.any(String),
        candidates: [
          { id: 'cb-repo', name: 'acme/widget' },
          { id: 'cb-other', name: 'shop' },
        ],
      },
    });

    stdout = [];
    expect(await answered(projectConfigCommand(store(), 'nope', { json: true }))).toBe(2);
    expect(JSON.parse(stdout.join(''))).toEqual({
      ok: false,
      refusal: { code: 'unknown_project', message: expect.any(String) },
    });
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
        ((await cli('project', 'list')).body as { projects: { baseBranch: string | null }[] })
          .projects[0]?.baseBranch;

      const set = await cli('project', 'set', '--project', id, '--base-branch', 'release');
      expect(set).toEqual({
        status: 0,
        body: { ok: true, project: { id, name: expect.any(String) }, baseBranch: 'release' },
      });
      expect(await stored()).toBe('release');

      const missing = await cli('project', 'set', '--project', id, '--base-branch', 'gone');
      expect(missing.status).toBe(2);
      expect(missing.body).toMatchObject({ ok: false, refusal: { code: 'base_branch_not_found' } });
      // The fix is the setting the operator used, not a config file they never touched.
      const setFix = (missing.body as { refusal: { message: string } }).refusal.message;
      expect(setFix).toContain('--clear-base-branch');
      expect(setFix).not.toContain('config.yaml');
      expect(await stored()).toBe('release');

      const refusedAdd = await cli(
        'project',
        'add',
        '--path',
        repoWithRemote(),
        '--base-branch',
        'gone'
      );
      expect(refusedAdd.status).toBe(2);
      expect(refusedAdd.body).toMatchObject({
        ok: false,
        refusal: { code: 'base_branch_not_found' },
      });
      const addFix = (refusedAdd.body as { refusal: { message: string } }).refusal.message;
      expect(addFix).toContain('--base-branch');
      expect(addFix).not.toContain('config.yaml');

      const cleared = await cli('project', 'set', '--project', id, '--clear-base-branch');
      expect(cleared.status, JSON.stringify(cleared.body)).toBe(0);
      expect(await stored()).toBeNull();
    });
  }

  it('says at add and set that a base branch was stored without a check', async () => {
    const repo = repoWithRemote();
    git(repo, ['remote', 'set-url', 'origin', join(repo, 'missing.git')]);
    const cli = cliIn(trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-home-'))));

    const added = await cli('project', 'add', '--path', repo, '--base-branch', 'one');
    expect(added).toMatchObject({
      status: 0,
      body: { project: { baseBranch: 'one' }, baseBranchUnchecked: { kind: 'remote_unavailable' } },
    });
    const { id } = (added.body as { project: Codebase }).project;
    expect(await cli('project', 'set', '--project', id, '--base-branch', 'two')).toMatchObject({
      status: 0,
      body: { baseBranch: 'two', baseBranchUnchecked: { kind: 'remote_unavailable' } },
    });
  });

  it('refuses, with no remote, a base branch the repository lacks at add and set', async () => {
    // A checkout with no remote and one branch, main: its local branches decide.
    const repo = join(
      trackTempRoot(realpathSync(mkdtempSync(join(tmpdir(), 'archon-local-')))),
      'r'
    );
    mkdirSync(repo);
    git(repo, ['init', '-qb', 'main']);
    git(repo, [
      '-c',
      'user.name=F',
      '-c',
      'user.email=f@example.test',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    ]);
    const cli = cliIn(trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-home-'))));
    const refusal = (body: unknown) => (body as { refusal: { message: string } }).refusal.message;
    const stored = async () =>
      ((await cli('project', 'list')).body as { projects: { baseBranch: string | null }[] })
        .projects[0]?.baseBranch;

    const refusedAdd = await cli('project', 'add', '--path', repo, '--base-branch', 'nobranch');
    expect(refusedAdd.status).toBe(2);
    expect(refusedAdd.body).toMatchObject({
      ok: false,
      refusal: { code: 'base_branch_not_found' },
    });
    expect(refusal(refusedAdd.body)).toContain('does not exist locally');
    expect(await stored()).toBeUndefined();

    const added = await cli('project', 'add', '--path', repo, '--base-branch', 'main');
    expect(added.status, JSON.stringify(added.body)).toBe(0);
    const id = (added.body as { project: Codebase }).project.id;
    expect(await stored()).toBe('main');

    const refusedSet = await cli('project', 'set', '--project', id, '--base-branch', 'nobranch');
    expect(refusedSet.status).toBe(2);
    expect(refusedSet.body).toMatchObject({
      ok: false,
      refusal: { code: 'base_branch_not_found' },
    });
    // The fix names what a repository with no remote has, not a remote it lacks.
    expect(refusal(refusedSet.body)).toContain('--clear-base-branch');
    expect(refusal(refusedSet.body)).not.toContain('remote has');
    expect(await stored()).toBe('main');

    const set = await cli('project', 'set', '--project', id, '--base-branch', 'main');
    expect(set.status, JSON.stringify(set.body)).toBe(0);
  });

  it('removes a project on the database store, forcing only with --force', async () => {
    const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-remove-folder-')));
    const home = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-home-')));
    const cli = cliIn(home);
    const added = await cli('project', 'add', '--path', dir, '--folder');
    expect(added.status, JSON.stringify(added.body)).toBe(0);
    const id = (added.body as { project: Codebase }).project.id;
    // The list shows the row the add returned: one shape, with the key holds and attention take.
    expect((await cli('project', 'list')).body).toEqual({
      ok: true,
      projects: [(added.body as { project: unknown }).project],
    });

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
        body: {
          ok: true,
          removed: { id, name: expect.any(String) },
          keptCheckout: (added.body as { project: { path: string } }).project.path,
          keptStorage: expect.stringContaining('workspaces'),
        },
      });
      expect(remove.mock.calls.map(([, options]) => options)).toEqual([
        { force: false },
        { force: true },
      ]);
    } finally {
      remove.mockRestore();
    }
    expect((await cli('project', 'list')).body).toEqual({ ok: true, projects: [] });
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

  it('reads a variable from standard input only, once the call is complete, and never prints it', async () => {
    const home = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-home-')));
    const [first, second, typed] = [randomUUID(), randomUUID(), randomUUID()];
    const secret = `${first}\n${second}\n`;
    const wasTty = process.stdin.isTTY;
    process.stdin.isTTY = false;
    const stdin = spyOn(dataFile, 'readStdin').mockResolvedValue(`${secret}\n`);
    const env = async (...args: string[]) => {
      const ran = await captureCli(['project', 'env', ...args, '--cwd', home], {
        ARCHON_HOME: home,
        DATABASE_URL: '',
        LOG_LEVEL: 'trace',
      });
      // Line by line: a log line would hold the whole value with its line breaks escaped.
      for (const text of [first, second, typed]) expect(ran.output).not.toContain(text);
      return { status: ran.status, stdout: ran.stdout };
    };
    const stored = (): unknown => {
      const db = new Database(join(home, 'archon.db'), { readonly: true });
      try {
        return db.query('SELECT key, value FROM remote_agent_codebase_env_vars').all();
      } finally {
        db.close();
      }
    };
    try {
      const added = await cliIn(home)('project', 'add', '--path', home, '--folder', '--name', 'p');
      expect(added.status, JSON.stringify(added.body)).toBe(0);

      // Each is refused without waiting for input.
      for (const args of [
        ['set', 'KEY'],
        ['set', '--project', 'p'],
        ['set', 'KEY', typed, '--project', 'p'],
        ['set', 'KEY', '--project', 'p', '--value', typed],
        ['set', 'KEY', '--project', 'p', `--value=${typed}`],
      ])
        expect((await env(...args)).status, args.join(' ')).toBe(1);
      expect(stdin).not.toHaveBeenCalled();

      // Only the last line break goes: a key file keeps its own.
      expect((await env('set', 'KEY', '--project', 'p')).status).toBe(0);
      expect(stored()).toEqual([{ key: 'KEY', value: secret }]);
      expect(await env('list', '--project', 'p')).toEqual({ status: 0, stdout: 'KEY\n' });

      // A command that failed before the pipe gives nothing, and replaces nothing.
      stdin.mockResolvedValue('');
      expect((await env('set', 'KEY', '--project', 'p')).status).toBe(1);
      expect(stored()).toEqual([{ key: 'KEY', value: secret }]);
    } finally {
      stdin.mockRestore();
      process.stdin.isTTY = wasTty;
    }
  });

  it('refuses rename, move, removal and variables on the file store, which they cannot read, and keeps the project', async () => {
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
    const unset = await cli(
      'project',
      'env',
      'unset',
      'TOKEN',
      '--project',
      (added.body as { project: Codebase }).project.id
    );
    expect(unset.status).toBe(1);
    expect(JSON.stringify(unset.body)).toContain('files');
    expect(((await cli('project', 'list')).body as { projects: unknown[] }).projects).toHaveLength(
      1
    );
    expect(readdirSync(dir)).toEqual([]);
  });
});
