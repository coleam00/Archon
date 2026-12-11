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
import { captureCli, captureWorkflowCommand } from '../test-support/command';
import {
  projectAddCommand,
  projectCommand,
  projectConfigCommand,
  projectListCommand,
  projectRemoveCommand,
} from './project';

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

  it('refuses an unknown subcommand, a missing project, or a set without exactly one change before opening the store', async () => {
    const cases: [string[], Partial<Parameters<typeof projectCommand>[1]>][] = [
      [['show'], {}],
      [['config'], {}],
      [['config', 'a', 'b'], {}],
      [['add', 'a', 'b'], {}],
      [['remove'], {}],
      [['set', 'a'], {}],
      [['set', 'a'], { baseBranch: 'dev', clearBaseBranch: true }],
    ];
    for (const [args, options] of cases) {
      stdout = [];
      expect(await projectCommand(args, { json: true, cwd: tmpdir(), ...options })).toBe(1);
      expect(JSON.parse(stdout.join('')).error).toStartWith('Usage: archon project');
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

describe('projectAddCommand', () => {
  const trackTempRoot = trackTempRoots();

  function git(cwd: string, args: string[]): void {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 10_000 });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  }

  /** Runs `body` against a real store in a scratch home, returning each JSON line written. */
  async function withStore(
    body: (
      add: (path: string, folder?: boolean) => Promise<number>,
      host: Parameters<typeof projectAddCommand>[0]
    ) => Promise<void>
  ): Promise<Record<string, unknown>[]> {
    const lines: Record<string, unknown>[] = [];
    const home = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-home-')));
    const result = await captureWorkflowCommand(home, async host => {
      const write = spyOn(process.stdout, 'write').mockImplementation(((
        chunk: string,
        callback?: () => void
      ) => {
        lines.push(JSON.parse(chunk) as Record<string, unknown>);
        callback?.();
        return true;
      }) as typeof process.stdout.write);
      try {
        await body((path, folder) => projectAddCommand(host, { path, folder, json: true }), host);
      } finally {
        write.mockRestore();
      }
    });
    expect(result.status, result.output).toBe(0);
    return lines;
  }

  it('registers a checkout once, lists it before any run, and reports a repeat as unchanged', async () => {
    const repo = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-add-repo-')));
    mkdirSync(join(repo, 'sub'));
    writeFileSync(join(repo, 'file.txt'), 'x\n');
    git(repo, ['init', '-qb', 'main']);
    git(repo, ['add', '.']);
    git(repo, ['-c', 'user.name=F', '-c', 'user.email=f@example.test', 'commit', '-qm', 'init']);

    const lines = await withStore(async (add, host) => {
      expect(await add(join(repo, 'sub'))).toBe(0);
      expect(await add(repo)).toBe(0);
      expect(await projectListCommand(host.records.codebases, { json: true })).toBe(0);
    });

    const [first, second, list] = lines as [
      { project: Codebase & { key: string }; registered: boolean },
      { project: Codebase & { key: string }; registered: boolean },
      { projects: (Codebase & { key: string })[] },
    ];
    expect(first.registered).toBe(true);
    expect(first.project.kind).toBe('repo');
    // A subdirectory registers the repository root.
    expect(realpathSync(first.project.default_cwd)).toBe(realpathSync(repo));
    expect(second.registered).toBe(false);
    expect(second.project.id).toBe(first.project.id);
    expect(list.projects.map(p => [p.id, p.key])).toEqual([[first.project.id, first.project.key]]);
  });

  it('refuses a non-git directory without --folder and registers it as a folder with it', async () => {
    const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-add-folder-')));
    const lines = await withStore(async add => {
      expect(await add(dir)).toBe(1);
      expect(await add(dir, true)).toBe(0);
    });
    // The recovery command names the absolute target, so it works from any directory.
    expect(lines[0]).toEqual({
      ok: false,
      error: `Error: Not in a git repository.\nRegister this directory as a folder project: run archon project add '${dir}' --folder.`,
    });
    expect(lines[1]).toMatchObject({ registered: true, project: { kind: 'folder' } });
  });

  it('answers a registered path with its row even after the directory is gone', async () => {
    const dir = trackTempRoot(realpathSync(mkdtempSync(join(tmpdir(), 'archon-add-moved-'))));
    const notes = join(dir, 'notes');
    mkdirSync(notes);
    const lines = await withStore(async add => {
      expect(await add(notes, true)).toBe(0);
      rmSync(notes, { recursive: true });
      expect(await add(notes)).toBe(0);
    });
    expect(lines[1]).toMatchObject({
      registered: false,
      project: { id: (lines[0] as { project: { id: string } }).project.id },
    });
  });

  it('refuses a non-git child of a registered folder rather than returning the folder', async () => {
    const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-add-folder-')));
    mkdirSync(join(dir, 'child'));
    const lines = await withStore(async add => {
      expect(await add(dir, true)).toBe(0);
      expect(await add(join(dir, 'child'))).toBe(1);
    });
    expect(lines[1]).toMatchObject({ ok: false });
    expect(String(lines[1]?.error)).toContain('Not in a git repository');
  });
});

describe('archon project remove', () => {
  const trackTempRoot = trackTempRoots();
  let remove: ReturnType<typeof spyOn<typeof projectDelete, 'deleteProject'>>;

  beforeEach(() => {
    remove = spyOn(projectDelete, 'deleteProject').mockResolvedValue(undefined);
  });

  afterEach(() => {
    remove.mockRestore();
  });

  /** A scratch database home with one registered folder project, and the CLI run in it. */
  async function registered() {
    const home = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-home-')));
    const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-remove-folder-')));
    const cli = async (...args: string[]) => {
      const result = await captureCli([...args, '--json', '--cwd', tmpdir()], {
        ARCHON_HOME: home,
        DATABASE_URL: '',
      });
      return { status: result.status, body: JSON.parse(result.stdout || result.stderr) };
    };
    const added = await cli('project', 'add', dir, '--folder');
    expect(added.status, JSON.stringify(added.body)).toBe(0);
    return { cli, id: (added.body as { project: Codebase }).project.id };
  }

  // DELETE /api/codebases/{id} runs the same cases (packages/server/src/routes/api.codebases.test.ts).
  for (const [kind, refusal] of Object.entries(PROJECT_REMOVAL_REFUSAL_CASES)) {
    it(`exits 1 on a ${kind} refusal, naming its kind and reason, without forcing`, async () => {
      const { cli, id } = await registered();
      const error = refusal();
      remove.mockRejectedValueOnce(error);
      const result = await cli('project', 'remove', id);
      expect(result.status).toBe(1);
      expect(result.body).toEqual({ ok: false, error: error.message, refusal: kind });
      expect(remove.mock.calls.map(([, options]) => options)).toEqual([{ force: false }]);
    });
  }

  it('removes the named project, forced only with --force', async () => {
    const { cli, id } = await registered();
    expect((await cli('project', 'remove', id)).body).toMatchObject({ removed: { id } });
    expect((await cli('project', 'remove', id, '--force')).status).toBe(0);
    expect(remove.mock.calls.map(([codebase, options]) => [codebase.id, options])).toEqual([
      [id, { force: false }],
      [id, { force: true }],
    ]);
  });

  it('refuses an unknown or ambiguous project before removing anything', async () => {
    const store = {
      listCodebaseClaims: async () => [
        ...ROWS,
        codebase({ id: 'cb-two', name: 'notes', kind: 'folder' }),
      ],
      getCodebase: async (id: string) => ROWS.find(row => row.id === id) ?? null,
    };
    const write = spyOn(process.stdout, 'write').mockImplementation(((
      _chunk: string,
      callback?: () => void
    ) => {
      callback?.();
      return true;
    }) as typeof process.stdout.write);
    try {
      expect(await projectRemoveCommand(store, 'nope', { json: true })).toBe(1);
      expect(await projectRemoveCommand(store, 'notes', { json: true })).toBe(1);
    } finally {
      write.mockRestore();
    }
    expect(remove).not.toHaveBeenCalled();
  });
});

describe('archon project set and remove through the CLI', () => {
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
      const added = await cli('project', 'add', repo);
      expect(added.status, JSON.stringify(added.body)).toBe(0);
      const id = (added.body as { project: Codebase }).project.id;
      const stored = async () =>
        ((await cli('project', 'list')).body as { projects: Codebase[] }).projects[0]
          ?.default_branch;

      const set = await cli('project', 'set', id, '--base-branch', 'release');
      expect(set.status, JSON.stringify(set.body)).toBe(0);
      expect(await stored()).toBe('release');

      const missing = await cli('project', 'set', id, '--base-branch', 'gone');
      expect(missing.status).toBe(1);
      expect(String((missing.body as { error: string }).error)).toContain("'gone' not found");
      expect(await stored()).toBe('release');

      const cleared = await cli('project', 'set', id, '--clear-base-branch');
      expect(cleared.status, JSON.stringify(cleared.body)).toBe(0);
      expect(await stored()).toBeNull();
    });
  }

  it('removes a project on the database store', async () => {
    const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-remove-folder-')));
    const home = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-home-')));
    const cli = cliIn(home);
    const added = await cli('project', 'add', dir, '--folder');
    expect(added.status, JSON.stringify(added.body)).toBe(0);
    const removed = await cli(
      'project',
      'remove',
      (added.body as { project: Codebase }).project.id
    );
    expect(removed.status, JSON.stringify(removed.body)).toBe(0);
    expect((await cli('project', 'list')).body).toEqual({ projects: [] });
  });

  it('refuses removal on the file store, which removal cannot read, and keeps the project', async () => {
    const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-remove-folder-')));
    const home = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-home-')));
    writeFileSync(join(home, 'config.yaml'), 'store: files\n');
    const cli = cliIn(home);
    const added = await cli('project', 'add', dir, '--folder');
    expect(added.status, JSON.stringify(added.body)).toBe(0);
    const removed = await cli(
      'project',
      'remove',
      (added.body as { project: Codebase }).project.id
    );
    expect(removed.status).not.toBe(0);
    expect(JSON.stringify(removed.body)).toContain('files');
    expect(((await cli('project', 'list')).body as { projects: unknown[] }).projects).toHaveLength(
      1
    );
    expect(readdirSync(dir)).toEqual([]);
  });
});
