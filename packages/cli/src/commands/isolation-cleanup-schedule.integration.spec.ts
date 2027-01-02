// @archon-test-isolated
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { scheduleResultPath } from '@archon/core/operations/schedule-result-record';
import { SCHEDULE_KEY_ENV, scheduledJob } from '../triggers/native-schedule';
import { scheduledCliProgramArguments } from '../utils/cli-program-arguments';
import { registerLocalProject } from '@archon/core/handlers/register-local-project';
import { captureWorkflowCommand } from '../test-support/command';
import { route, runRoute } from '../test-support/cli-route';
import { settle } from '../test-support/in-process-executor';
import { isolationCleanupScheduleConfig } from './isolation-schedule';
import { readArchonDb } from '../test-support/archon-db';

const trackTempRoot = trackTempRoots();
const CLI_ENTRY = resolve(import.meta.dir, '..', 'cli.ts');

function createFixture(): {
  repo: string;
  home: string;
  env: NodeJS.ProcessEnv;
  git: (...args: string[]) => string;
} {
  const root = trackTempRoot(realpathSync(mkdtempSync(join(tmpdir(), 'archon-cleanup-schedule-'))));
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  const origin = join(root, 'origin.git');
  mkdirSync(home);
  mkdirSync(join(repo, '.archon', 'workflows'), { recursive: true });
  function git(...args: string[]): string {
    const result = Bun.spawnSync(['git', '-C', repo, ...args]);
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  }
  git('init', '-q', '--initial-branch=main');
  git('init', '-q', '--bare', origin);
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('remote', 'add', 'origin', origin);
  writeFileSync(join(repo, '.archon', 'config.yaml'), 'worktree:\n  baseBranch: main\n');
  const workflows = {
    // Its commit lands on origin/main, so the merge covers the branch.
    land: 'set -e; echo landed > landed.txt; git add landed.txt; git commit -qm land; git push -q origin HEAD:main',
    dirty: 'echo work > uncommitted.txt',
  };
  for (const [name, bash] of Object.entries(workflows)) {
    writeFileSync(
      join(repo, '.archon', 'workflows', `${name}.yaml`),
      `name: ${name}\ndescription: Cleanup schedule fixture\nnodes:\n  - id: work\n    bash: ${JSON.stringify(bash)}\n`
    );
  }
  git('add', '.');
  git('commit', '-qm', 'fixture');
  git('push', '-q', 'origin', 'main');
  const env = {
    ...process.env,
    ARCHON_HOME: home,
    DATABASE_URL: '',
    ARCHON_TELEMETRY_DISABLED: '1',
  };
  return { repo, home, env, git };
}

function readEnvironments(
  home: string
): { branch_name: string; working_path: string; status: string }[] {
  return readArchonDb(home, database =>
    database
      .query<{ branch_name: string; working_path: string; status: string }, []>(
        'SELECT branch_name, working_path, status FROM remote_agent_isolation_environments'
      )
      .all()
  );
}

describe('isolation cleanup schedule', () => {
  test('one scheduled pass releases a merged worktree, keeps one with uncommitted changes and records how it ended', async () => {
    const fixture = createFixture();
    // The worktrees are setup, so they are made in-process; the scheduled pass is the subject.
    const added = await captureWorkflowCommand(fixture.home, async host => {
      const registered = await registerLocalProject(host.records.codebases, {
        path: fixture.repo,
        name: 'cleanup',
      });
      if (registered.status !== 'registered') throw new Error('project add refused');
    });
    if (added.status !== 0) throw new Error(added.output);
    const env = { ARCHON_HOME: fixture.home, DATABASE_URL: '', WORKFLOW_ID: '' };
    for (const [workflow, branch] of [
      ['land', 'land-branch'],
      ['dirty', 'dirty-branch'],
    ]) {
      const start = await runRoute(env, fixture.repo, route.run, [
        ...['workflow', 'run', '--workflow', workflow, '--project', 'cleanup'],
        ...['--branch', branch, '--no-follow'],
      ]);
      if (start.exitCode !== 0) throw new Error(start.stderr);
      for (const ran of await settle(env, fixture.repo))
        if (ran.exitCode !== 0) throw new Error(ran.stderr);
    }
    const before = readEnvironments(fixture.home);
    expect(before.map(env => [env.branch_name, env.status]).sort()).toEqual([
      ['dirty-branch', 'active'],
      ['land-branch', 'active'],
    ]);

    // Run the installed job's command the way launchd would: from its working directory,
    // which is the Archon home and not a git repository.
    const config = isolationCleanupScheduleConfig(undefined, fixture.env);
    expect(config.workingDirectory).toBe(fixture.home);
    const archonArguments = config.programArguments.slice(scheduledCliProgramArguments().length);
    const key = scheduledJob(config).key ?? '';
    const runJob = () =>
      Bun.spawnSync([process.execPath, CLI_ENTRY, ...archonArguments], {
        cwd: config.workingDirectory,
        env: { ...fixture.env, [SCHEDULE_KEY_ENV]: key },
      });
    const recorded = async () => JSON.parse(await Bun.file(scheduleResultPath(config)).text());
    const pass = runJob();
    if (pass.exitCode !== 0) throw new Error(pass.stderr.toString());
    expect(await recorded()).toMatchObject({
      key,
      ok: true,
      totals: { cleaned: 1, failed: 0 },
      failures: [],
    });

    const after = new Map(readEnvironments(fixture.home).map(env => [env.branch_name, env]));
    const landed = after.get('land-branch');
    const dirty = after.get('dirty-branch');
    expect(landed?.status).toBe('destroyed');
    expect(
      existsSync(before.find(env => env.branch_name === 'land-branch')?.working_path ?? '')
    ).toBe(false);
    expect(fixture.git('branch', '--list', 'land-branch')).toBe('');
    expect(dirty?.status).toBe('active');
    expect(existsSync(join(dirty?.working_path ?? '', 'uncommitted.txt'))).toBe(true);

    // A store that does not open is the run's own recorded failure.
    for (const suffix of ['-wal', '-shm'])
      rmSync(join(fixture.home, `archon.db${suffix}`), { force: true });
    writeFileSync(join(fixture.home, 'archon.db'), 'not a database');
    expect(runJob().exitCode).toBe(1);
    expect(await recorded()).toMatchObject({ key, ok: false, error: expect.any(String) });
  }, 30_000);
});
