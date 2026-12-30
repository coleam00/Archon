// @archon-test-isolated
import { afterAll, afterEach, beforeAll, describe, expect, test, spyOn } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerLocalProject } from '@archon/core/handlers/register-local-project';
import { registerHostProviders } from '@archon/core/providers/register-host-providers';
import { clearRegistry, isRegisteredProvider } from '@archon/providers';
import * as routeLoader from '../routes/route-loader';
import { captureCli, captureWorkflowCommand } from '../test-support/command';
import { settle } from '../test-support/in-process-executor';
import * as gitModule from '@archon/git';
import { removeTempTree } from '@archon/paths/test-utils';
import { readArchonDb, writeArchonDb } from '../test-support/archon-db';

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await removeTempTree(root);
});

function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 10_000 });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

/** `archon project add --path <path> --name <name>`, as the operator registers a project. */
async function addProject(home: string, path: string, name: string): Promise<void> {
  const added = await captureWorkflowCommand(home, async host => {
    const registered = await registerLocalProject(host.records.codebases, { path, name });
    if (registered.status !== 'registered') throw new Error('project add refused');
  });
  if (added.status !== 0) throw new Error(added.output);
}

/**
 * `workflow run --workflow <workflow> --project <project> --no-follow <flags>` from `cwd`, then
 * the start's executor in this process; both must exit 0.
 */
async function runToEnd(
  env: NodeJS.ProcessEnv,
  cwd: string,
  project: string,
  workflow: string,
  flags: string[]
): Promise<void> {
  const args = ['workflow', 'run', '--workflow', workflow, '--project', project, '--no-follow'];
  const started = await captureCli([...args, ...flags, '--cwd', cwd], env);
  expect(started.status, started.output).toBe(0);
  // The route loader registers providers once per process, and `captureCli` clears them after
  // each invocation, so the executor's route registers them again, as its own process would.
  const register = spyOn(routeLoader, 'registerProviders').mockImplementation(async () => {
    if (!isRegisteredProvider('claude')) await registerHostProviders();
  });
  try {
    for (const ran of await settle(env, cwd)) expect(ran.exitCode, ran.stderr).toBe(0);
  } finally {
    register.mockRestore();
    clearRegistry();
  }
}

function initRepo(repo: string, remote: string, file: string): void {
  mkdirSync(join(repo, 'subdir'), { recursive: true });
  mkdirSync(join(repo, '.archon', 'workflows'), { recursive: true });
  writeFileSync(join(repo, file), 'committed\n');
  writeFileSync(join(repo, '.gitignore'), 'projects/\n');
  writeFileSync(
    join(repo, '.archon', 'workflows', 'probe.yaml'),
    `name: probe\ndescription: Probe checkout\nnodes:\n  - id: probe\n    bash: cat ${file}\n`
  );
  // A completed run removes a clean worktree it created; the untracked file keeps it
  // for the tests that inspect the checkout afterwards.
  writeFileSync(
    join(repo, '.archon', 'workflows', 'probe-keep.yaml'),
    `name: probe-keep\ndescription: Probe checkout and keep it\nnodes:\n  - id: probe\n    bash: cat ${file} && echo kept > kept.txt\n`
  );
  git(repo, ['init', '-qb', 'main']);
  // Windows runners default to core.autocrlf=true, which would check the file
  // out as CRLF in the run's worktree.
  git(repo, ['config', 'core.autocrlf', 'false']);
  git(repo, ['add', '.']);
  git(repo, [
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'commit',
    '-qm',
    'fixture',
  ]);
  git(repo, ['init', '--bare', '-q', '--initial-branch=main', remote]);
  git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['push', '-qu', 'origin', 'main']);
}

// The creating run is shared so that each test makes one real run: three runs in one test sat
// at the edge of the time limit on Windows.
describe('a worktree cut in a repository with no remote', () => {
  let root = '';
  let home = '';
  let repo = '';
  let out = '';
  let cutRun = '';
  const env = { ARCHON_HOME: '', DATABASE_URL: '', WORKFLOW_ID: '', ARCHON_NODE_EXECUTION: '' };

  const latestRun = (): string => {
    const row = readArchonDb(home, db =>
      db
        .query<{ id: string }, []>(
          'SELECT id FROM remote_agent_workflow_runs ORDER BY started_at DESC, rowid DESC LIMIT 1'
        )
        .get()
    );
    if (!row) throw new Error('No run recorded');
    return row.id;
  };

  /** Runs `base` with `flags` and returns the base branch it reported. */
  const reportedBase = async (flags: string[]): Promise<string> => {
    rmSync(out, { force: true });
    await runToEnd(env, repo, 'repo', 'base', flags);
    return readFileSync(out, 'utf8').trim();
  };

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'archon-no-remote-reuse-'));
    repo = join(root, 'repo');
    home = join(root, 'home');
    out = join(root, 'base.out');
    env.ARCHON_HOME = home;
    mkdirSync(join(repo, '.archon', 'workflows'), { recursive: true });
    writeFileSync(
      join(repo, '.archon', 'workflows', 'base.yaml'),
      `name: base\ndescription: Report the base\nnodes:\n  - id: base\n    bash: echo "$BASE_BRANCH" > '${out}'\n`
    );
    git(repo, ['init', '-qb', 'trunk']);
    git(repo, ['add', '.']);
    git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'fixture']);
    await addProject(home, repo, 'repo');
    expect(await reportedBase(['--branch', 'repeat']), 'creates').toBe('trunk');
    cutRun = latestRun();
  });

  afterAll(async () => {
    await removeTempTree(root);
  });

  test('a run that reuses the worktree by branch keeps the base it was cut from', async () => {
    expect(await reportedBase(['--branch', 'repeat'])).toBe('trunk');
  });

  test('a run that adopts the run that cut the worktree keeps its base', async () => {
    expect(await reportedBase(['--adopt', cutRun])).toBe('trunk');
  });
});

test('a legacy relative registration refuses a run and is left alone by cleanup, both with recovery guidance', async () => {
  const root = mkdtempSync(join(tmpdir(), 'archon-legacy-cwd-'));
  roots.push(root);
  const home = join(root, 'home');
  const repo = join(root, 'legacy-project');
  initRepo(repo, join(root, 'remote.git'), 'probe.txt');
  // Every git call the CLI makes, recorded on its way through.
  let gitCalls: { command: string; args: string[] }[] = [];
  const execFileAsync = gitModule.execFileAsync;
  const recording = spyOn(gitModule, 'execFileAsync').mockImplementation(
    async (command, args, options) => {
      gitCalls.push({ command, args: [...args] });
      return execFileAsync(command, args, options);
    }
  );
  const env = { ARCHON_HOME: home, DATABASE_URL: '', WORKFLOW_ID: '', ARCHON_NODE_EXECUTION: '' };
  const run = (args: string[]) => captureCli([...args, '--cwd', repo], env);
  await addProject(home, repo, 'legacy-project');
  await runToEnd(env, repo, 'legacy-project', 'probe-keep', [
    '--branch',
    'legacy-probe',
    '--from',
    'main',
  ]);
  try {
    const missingPath = join(root, 'missing-worktree');
    const { project, env } = writeArchonDb(home, db => {
      const project = db
        .query<{ id: string; name: string }, []>('SELECT id, name FROM remote_agent_codebases')
        .get();
      if (!project) throw new Error('Missing registration');
      const env = db
        .query<{ id: string; working_path: string; branch_name: string }, []>(
          'SELECT id, working_path, branch_name FROM remote_agent_isolation_environments'
        )
        .get();
      if (!env) throw new Error('Missing isolation environment');
      db.run("UPDATE remote_agent_isolation_environments SET created_at = '2000-01-01 00:00:00'");
      db.run(
        `INSERT INTO remote_agent_isolation_environments
         (id, codebase_id, workflow_type, workflow_id, provider, working_path, branch_name,
          created_by_platform, created_at)
         VALUES (?, ?, 'task', 'missing', 'worktree', ?, 'missing', 'cli', '2000-01-01 00:00:00')`,
        [crypto.randomUUID(), project.id, missingPath]
      );
      db.run("UPDATE remote_agent_codebases SET default_cwd = 'projects/some-repo'");
      return { project, env };
    });
    const recorded = () => gitCalls;
    expect(recorded().some(call => call.command === 'git' && call.args.at(-1) === 'remote')).toBe(
      true
    );
    gitCalls = [];
    const start = ['workflow', 'run', '--workflow', 'probe', '--project', project.name];
    // Cleanup covers every project, so it reports this one as failed and still exits 0.
    for (const { args, status } of [
      { args: [...start, '--no-follow'], status: 1 },
      { args: [...start, '--no-worktree', '--no-follow'], status: 1 },
      { args: ['isolation', 'cleanup', '--days', '7'], status: 0 },
    ]) {
      const legacy = await run(args);
      expect(legacy.status, legacy.output).toBe(status);
      expect(legacy.output).toContain(project.name);
      expect(legacy.output).toContain('projectMove');
    }
    expect(
      recorded().filter(
        call =>
          call.command === 'git' &&
          call.args.some(
            (arg, index) => arg === '-C' && call.args[index + 1] === 'projects/some-repo'
          )
      )
    ).toEqual([]);
    expect(existsSync(env.working_path)).toBe(true);
    expect(git(repo, ['branch', '--list', env.branch_name])).toContain(env.branch_name);
    readArchonDb(home, db => {
      expect(
        db
          .query<{ status: string }, []>('SELECT status FROM remote_agent_isolation_environments')
          .all()
          .every(row => row.status === 'active')
      ).toBe(true);
      expect(
        db
          .query<{ default_cwd: string }, []>('SELECT default_cwd FROM remote_agent_codebases')
          .get()?.default_cwd
      ).toBe('projects/some-repo');
    });
  } finally {
    recording.mockRestore();
  }
});

test('list and fixture testing discover only a registered inner folder from its descendant', async () => {
  const root = mkdtempSync(join(tmpdir(), 'archon-folder-discovery-'));
  roots.push(root);
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  const folder = join(repo, 'ops');
  const descendant = join(folder, 'deep');
  mkdirSync(descendant, { recursive: true });
  git(repo, ['init', '-q']);
  for (const [directory, name] of [
    [repo, 'outer-only'],
    [folder, 'inner-only'],
  ] as const) {
    const workflows = join(directory, '.archon', 'workflows', name);
    mkdirSync(join(workflows, 'fixtures'), { recursive: true });
    writeFileSync(
      join(directory, '.archon', 'config.yaml'),
      'defaults:\n  loadDefaultWorkflows: false\n  loadDefaultCommands: false\n'
    );
    writeFileSync(
      join(workflows, 'workflow.yaml'),
      `name: ${name}\ndescription: Discovery proof\nnodes:\n  - id: probe\n    bash: echo probe\n`
    );
    writeFileSync(
      join(workflows, 'fixtures', 'probe.stubs.yaml'),
      'fixture:\n  expect: completed\nprobe: stub\n'
    );
  }
  const registered = await captureWorkflowCommand(home, async host => {
    const { registerFolder } = await import('@archon/core/handlers/clone');
    await registerFolder(host.records.codebases, folder);
  });
  expect(registered.status, registered.output).toBe(0);
  for (const args of [
    ['workflow', 'list'],
    ['workflow', 'test', 'inner-only'],
  ]) {
    const result = await captureCli([...args, '--cwd', descendant], { ARCHON_HOME: home });
    expect(result.status, result.output).toBe(0);
    expect(result.stdout).toContain('inner-only');
    expect(result.stdout).not.toContain('outer-only');
  }
});
