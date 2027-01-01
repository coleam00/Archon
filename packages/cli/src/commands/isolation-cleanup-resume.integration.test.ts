// @archon-test-isolated
/**
 * Stale cleanup against a real Git worktree and SQLite. A checkout with uncommitted edits
 * is a protected skip. A failed run resumed after cleanup read its eligibility and before
 * it set its removal claim keeps the checkout and stays running.
 */
import { expect, mock, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { readArchonDb, writeArchonDb } from '../test-support/archon-db';

const envs = { ...(await import('@archon/core/db/isolation-environments')) };
let beforeClaim: (() => Promise<void>) | undefined;
mock.module('@archon/core/db/isolation-environments', () => ({
  ...envs,
  withCheckoutRemoval: (async (env, lease, remove) => {
    const hook = beforeClaim;
    beforeClaim = undefined;
    await hook?.();
    return envs.withCheckoutRemoval(env, lease, remove);
  }) satisfies typeof envs.withCheckoutRemoval,
}));

const { captureCommand, captureWorkflowCommand } = await import('../test-support/command');
const { route, runRoute } = await import('../test-support/cli-route');
const { settle } = await import('../test-support/in-process-executor');
const { registerLocalProject } = await import('@archon/core/handlers/register-local-project');
const { sweepStaleCleanup } = await import('@archon/core/operations/isolation-operations');
type StaleSweep = Awaited<ReturnType<typeof sweepStaleCleanup>>;
const { resumeWorkflowRun } = await import('@archon/core/db/workflows');

const trackTempRoot = trackTempRoots();

function fixture(): { repo: string; home: string } {
  const root = trackTempRoot(realpathSync(mkdtempSync(join(tmpdir(), 'archon-cleanup-resume-'))));
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  const origin = join(root, 'origin.git');
  mkdirSync(home);
  mkdirSync(join(repo, '.archon', 'workflows'), { recursive: true });
  const git = (...args: string[]): void => {
    // An old commit: a recent one keeps the worktree before the checks these tests reach.
    const result = Bun.spawnSync(['git', '-C', repo, ...args], {
      env: { ...process.env, GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' },
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  };
  git('init', '-q', '--initial-branch=main');
  git('init', '-q', '--bare', origin);
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('remote', 'add', 'origin', origin);
  writeFileSync(join(repo, '.archon', 'config.yaml'), 'worktree:\n  baseBranch: main\n');
  writeFileSync(
    join(repo, '.archon', 'workflows', 'fail.yaml'),
    'name: fail\ndescription: Cleanup resume fixture\nnodes:\n  - id: work\n    bash: "exit 1"\n'
  );
  git('add', '.');
  git('commit', '-qm', 'fixture');
  git('push', '-q', 'origin', 'main');
  return { repo, home };
}

/** Start the failing workflow on `branch` and run it to its end, in this process. */
async function failOnBranch(home: string, repo: string, branch: string): Promise<void> {
  const added = await captureWorkflowCommand(home, async host => {
    const registered = await registerLocalProject(host.records.codebases, {
      path: repo,
      name: 'cleanup',
    });
    if (registered.status !== 'registered') throw new Error('project add refused');
  });
  if (added.status !== 0) throw new Error(added.output);
  const env = { ARCHON_HOME: home, DATABASE_URL: '', WORKFLOW_ID: '' };
  const start = await runRoute(env, repo, route.run, [
    ...['workflow', 'run', '--workflow', 'fail', '--project', 'cleanup'],
    ...['--branch', branch, '--no-follow'],
  ]);
  if (start.exitCode !== 0) throw new Error(start.stderr);
  await settle(env, repo);
}

/** Backdate the run, its environment and any conversation past the stale window. */
function ageEverything(home: string): { runId: string; workingPath: string } {
  return writeArchonDb(home, db => {
    const old = "datetime('now', '-3 days')";
    db.run(`UPDATE remote_agent_isolation_environments SET created_at = ${old}`);
    db.run(`UPDATE remote_agent_conversations SET last_activity_at = ${old}`);
    db.run(
      `UPDATE remote_agent_workflow_runs SET completed_at = ${old}, last_activity_at = ${old}`
    );
    const run = db
      .query<{ id: string; status: string }, []>(
        'SELECT id, status FROM remote_agent_workflow_runs'
      )
      .get();
    const env = db
      .query<{ working_path: string }, []>(
        'SELECT working_path FROM remote_agent_isolation_environments'
      )
      .get();
    expect(run?.status).toBe('failed');
    return { runId: run!.id, workingPath: env!.working_path };
  });
}

function readState(home: string): { runStatus?: string; envStatus?: string } {
  return readArchonDb(home, db => {
    return {
      runStatus: db
        .query<{ status: string }, []>('SELECT status FROM remote_agent_workflow_runs')
        .get()?.status,
      envStatus: db
        .query<{ status: string }, []>('SELECT status FROM remote_agent_isolation_environments')
        .get()?.status,
    };
  });
}

/** The stale cleanup by one day, as the operation runs it, in `home`. */
async function staleSweep(home: string): Promise<StaleSweep> {
  let sweep: StaleSweep | undefined;
  const run = await captureCommand({ ARCHON_HOME: home }, async () => {
    const { setPlatformPolicies } = await import('@archon/core/platforms/registry');
    const { defaultPlatformPolicies } = await import('@archon/adapters/platform-policies');
    setPlatformPolicies(defaultPlatformPolicies);
    sweep = await sweepStaleCleanup(1);
  });
  if (sweep === undefined) throw new Error(`The stale cleanup failed: ${run.output}`);
  return sweep;
}

test('a stale checkout with uncommitted edits is skipped', async () => {
  const { repo, home } = fixture();
  await failOnBranch(home, repo, 'edited-branch');
  const { workingPath } = ageEverything(home);
  const edited = join(workingPath, '.archon', 'config.yaml');
  writeFileSync(edited, 'edited\n');

  const sweep = await staleSweep(home);

  expect(sweep.totals).toEqual({ cleaned: 0, skipped: 1, failed: 0, notChecked: 0 });
  expect(sweep.projects[0]?.worktrees[0]).toMatchObject({
    outcome: 'skipped',
    reason: 'has uncommitted changes',
  });
  expect(readFileSync(edited, 'utf8')).toBe('edited\n');
  expect(readState(home).envStatus).toBe('active');
}, 30_000);

test('a failed run resumed after the stale read and before the claim keeps its checkout', async () => {
  const { repo, home } = fixture();
  await failOnBranch(home, repo, 'resume-branch');
  const { runId, workingPath } = ageEverything(home);
  expect(existsSync(workingPath)).toBe(true);

  beforeClaim = async () => {
    await resumeWorkflowRun(runId);
  };
  const sweep = await staleSweep(home);

  expect(beforeClaim).toBeUndefined();
  expect(sweep.projects[0]?.worktrees[0]).toMatchObject({
    outcome: 'skipped',
    reason: expect.stringContaining(`run ${runId.slice(0, 8)} is running`),
  });
  expect(existsSync(workingPath)).toBe(true);
  expect(readState(home)).toEqual({ runStatus: 'running', envStatus: 'active' });
}, 30_000);
