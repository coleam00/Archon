// @archon-test-isolated
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerLocalProject } from '@archon/core/handlers/register-local-project';
import { registerHostProviders } from '@archon/core/providers/register-host-providers';
import { clearRegistry, isRegisteredProvider } from '@archon/providers';
import * as routeLoader from '../routes/route-loader';
import { captureCli, captureWorkflowCommand } from '../test-support/command';
import { route, runRoute } from '../test-support/cli-route';
import { settle } from '../test-support/in-process-executor';
import { removeTempTree } from '@archon/paths/test-utils';

const cleanupPaths: string[] = [];

// The CLI registers the providers once per process before its route; here every command
// shares the process and `captureWorkflowCommand` clears the registry after its own, so each
// route registers them again when they are gone. The repository's config names one.
beforeEach(() => {
  spyOn(routeLoader, 'registerProviders').mockImplementation(async () => {
    if (!isRegisteredProvider('claude')) await registerHostProviders();
  });
});

afterEach(async () => {
  clearRegistry();
  for (const path of cleanupPaths.splice(0)) await removeTempTree(path);
});

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync(
    'git',
    [
      '-c',
      'user.email=t@example.com',
      '-c',
      'user.name=t',
      '-c',
      'init.defaultBranch=main',
      ...args,
    ],
    { cwd, encoding: 'utf8' }
  );
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

async function runCli(args: string[], cwd: string, archonHome: string): Promise<string> {
  // --verbose keeps the executor's info logs, including `workflow_provider_resolved`.
  const result = await captureCli([...args, '--verbose', '--cwd', cwd], {
    ARCHON_HOME: archonHome,
  });
  return result.output;
}

interface Started {
  /** The start's exit code: 0 once it is recorded, whatever its executor then does. */
  startCode: number;
  /** The executors' exit codes, in the order they ran. */
  executorCodes: number[];
  /** Everything the start and its executors printed, logs included. */
  output: string;
}

/**
 * `workflow run --workflow launch-config --no-follow [--branch <branch>]` in the repository,
 * registered first, then executed by the in-process executor.
 */
async function startRun(repo: string, archonHome: string, branch?: string): Promise<Started> {
  // A suite run inside a workflow node inherits its run identity; no command here may act
  // as that node. A runner may have no USER to name the operator by.
  const env = {
    WORKFLOW_ID: '',
    ARCHON_NODE_EXECUTION: '',
    ARCHON_TRIGGER_HOST: '',
    ARCHON_HOME: archonHome,
    ARCHON_USER_ID: 'launch-config',
  };
  const added = await captureWorkflowCommand(archonHome, async host => {
    const registered = await registerLocalProject(host.records.codebases, {
      path: repo,
      name: 'repo',
    });
    if (registered.status !== 'registered') throw new Error('project add refused');
  });
  if (added.status !== 0) throw new Error(added.output);
  const started = await runRoute(env, repo, route.run, [
    ...['workflow', 'run', '--workflow', 'launch-config', '--project', 'repo', '--no-follow'],
    ...['--message', 'go'],
    ...(branch === undefined ? [] : ['--branch', branch]),
  ]);
  const ran = await settle(env, repo);
  return {
    startCode: started.exitCode,
    executorCodes: ran.map(output => output.exitCode),
    output: [started, ...ran].map(output => output.stdout + output.stderr).join('\n'),
  };
}

/** `startRun`, for a start that must be recorded; returns what it printed. */
async function runStarted(repo: string, archonHome: string, branch?: string): Promise<string> {
  const started = await startRun(repo, archonHome, branch);
  if (started.startCode !== 0) throw new Error(started.output);
  return started.output;
}

/** Providers the executor resolved, in log order, from the CLI's JSON log lines. */
function resolvedProviders(output: string): string[] {
  return output
    .split('\n')
    .filter(line => line.includes('"workflow_provider_resolved"'))
    .map(line => (JSON.parse(line) as { provider: string }).provider);
}

interface RunRow {
  id: string;
  status: string;
  working_path: string;
  assistant: string | null;
}

function latestRun(archonHome: string): RunRow {
  // No concurrent writer: every CLI call here has finished. rowid, not
  // started_at: SQLite timestamps have one-second resolution and two runs can share one.
  const database = new Database(join(archonHome, 'archon.db'), { readonly: true });
  try {
    const row = database
      .query<RunRow, []>(
        "SELECT id, status, working_path, json_extract(metadata, '$.ai_configuration.assistant') AS assistant FROM remote_agent_workflow_runs ORDER BY rowid DESC LIMIT 1"
      )
      .get();
    if (row === null) throw new Error('no run row was recorded');
    return row;
  } finally {
    database.close();
  }
}

/**
 * How many nodes started in the runs recorded after run `runId`. A start refused before
 * workflow execution starts none, whether it is refused before or after its run row exists.
 */
function nodesStartedAfter(archonHome: string, runId: string): number {
  const database = new Database(join(archonHome, 'archon.db'), { readonly: true });
  try {
    const row = database
      .query<{ started: number }, [string]>(
        `SELECT count(*) AS started FROM remote_agent_workflow_events e
         JOIN remote_agent_workflow_runs r ON r.id = e.workflow_run_id
         WHERE e.event_type = 'node_started'
           AND r.rowid > (SELECT rowid FROM remote_agent_workflow_runs WHERE id = ?)`
      )
      .get(runId);
    return row?.started ?? 0;
  } finally {
    database.close();
  }
}

/**
 * A repository with a pushed `main` whose committed config selects claude. `settle`
 * succeeds and `gate` fails until a `go` file exists in the worktree, which leaves a resumable run.
 */
function createRepo(root: string, trackConfig: boolean): string {
  const origin = join(root, 'origin.git');
  const repo = join(root, 'repo');
  mkdirSync(origin, { recursive: true });
  git(origin, 'init', '-q', '--bare');
  mkdirSync(join(repo, '.archon', 'workflows'), { recursive: true });
  git(repo, 'init', '-q');
  git(repo, 'remote', 'add', 'origin', origin);
  writeFileSync(
    join(repo, '.archon', 'workflows', 'launch-config.yaml'),
    [
      'name: launch-config',
      'description: launch config probe',
      'nodes:',
      '  - id: settle',
      '    bash: echo settled',
      '  - id: gate',
      '    depends_on: [settle]',
      '    bash: test -f go',
      '',
    ].join('\n')
  );
  const config = join(repo, '.archon', 'config.yaml');
  if (trackConfig) {
    writeFileSync(config, 'assistant: claude\nworktree:\n  baseBranch: main\n');
  } else {
    writeFileSync(join(repo, '.gitignore'), '.archon/config.yaml\n');
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'init');
  git(repo, 'push', '-q', 'origin', 'main');
  return repo;
}

/**
 * The operator edits `.archon/config.yaml` in the checkout they launch from and expects
 * a new isolated run to use it, even though the run's worktree only holds committed
 * content. The run records that config at launch, so later edits never change it.
 */
describe('workflow run launch config', () => {
  test.each([
    { name: 'an uncommitted', trackConfig: true },
    { name: 'a gitignored', trackConfig: false },
  ])(
    '$name launch-checkout config reaches an isolated run and survives a resume',
    async ({ trackConfig }) => {
      const root = mkdtempSync(join(tmpdir(), 'archon-launch-config-'));
      cleanupPaths.push(root);
      const archonHome = join(root, 'home');
      mkdirSync(archonHome, { recursive: true });
      const repo = createRepo(root, trackConfig);
      const config = join(repo, '.archon', 'config.yaml');
      writeFileSync(config, 'assistant: codex\nworktree:\n  baseBranch: main\n');

      const first = await runStarted(repo, archonHome);
      expect(first).toContain("Bash node 'gate' failed");
      expect(resolvedProviders(first)).toEqual(['codex']);

      const run = latestRun(archonHome);
      expect(run.status).toBe('failed');
      expect(run.assistant).toBe('codex');
      // The code still runs isolated: the worktree holds only what was pushed.
      expect(run.working_path).not.toBe(repo);
      const worktreeConfig = join(run.working_path, '.archon', 'config.yaml');
      if (trackConfig) expect(readFileSync(worktreeConfig, 'utf8')).toContain('claude');

      // Change the config in both places a continuation could read from.
      writeFileSync(config, 'assistant: pi\nworktree:\n  baseBranch: main\n');
      writeFileSync(worktreeConfig, 'assistant: pi\n');
      writeFileSync(join(run.working_path, 'go'), '');

      // The process `workflow resume --run` starts to continue the run, run in the foreground
      // so its output names the providers the continuation resolved.
      const resumed = await runCli(
        ['workflow', 'run', '--internal-resume-run', run.id],
        repo,
        archonHome
      );
      expect(resolvedProviders(resumed)).toEqual(['codex']);
      expect(latestRun(archonHome).assistant).toBe('codex');
    },
    120_000
  );

  test('a fresh run reusing a --branch worktree still reads the launch checkout', async () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-launch-config-'));
    cleanupPaths.push(root);
    const archonHome = join(root, 'home');
    mkdirSync(archonHome, { recursive: true });
    const repo = createRepo(root, true);
    const config = join(repo, '.archon', 'config.yaml');

    await runStarted(repo, archonHome, 'reuse-me');
    const firstRun = latestRun(archonHome);
    expect(firstRun.assistant).toBe('claude');

    // The reused worktree keeps its committed claude config; the operator's checkout
    // now says codex, and the new run must follow the checkout.
    writeFileSync(config, 'assistant: codex\nworktree:\n  baseBranch: main\n');
    const second = await runStarted(repo, archonHome, 'reuse-me');
    const secondRun = latestRun(archonHome);
    expect(secondRun.id).not.toBe(firstRun.id);
    expect(secondRun.working_path).toBe(firstRun.working_path);
    expect(secondRun.assistant).toBe('codex');
    expect(resolvedProviders(second)).toEqual(['codex']);
  }, 120_000);
});

describe('registered named-branch reuse', () => {
  test('refuses a non-branch symbolic HEAD before workflow execution', async () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-branch-reuse-'));
    cleanupPaths.push(root);
    const archonHome = join(root, 'home');
    mkdirSync(archonHome, { recursive: true });
    const repo = createRepo(root, true);
    const branch = 'refs/custom/foo';
    await runStarted(repo, archonHome, branch);
    const first = latestRun(archonHome);
    const target = first.working_path;
    writeFileSync(join(target, '.archon', 'config.yaml'), '# operator edits\n');
    writeFileSync(join(target, 'untracked.txt'), 'keep me\n');
    git(target, 'update-ref', branch, 'HEAD');
    git(target, 'symbolic-ref', 'HEAD', branch);
    const head = git(target, 'rev-parse', 'HEAD');
    const status = git(target, 'status', '--porcelain');

    await startRun(repo, archonHome, branch);
    expect(nodesStartedAfter(archonHome, first.id)).toBe(0);
    expect(git(target, 'symbolic-ref', 'HEAD').trim()).toBe(branch);
    expect(git(target, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(target, 'status', '--porcelain')).toBe(status);
    expect(readFileSync(join(target, '.archon', 'config.yaml'), 'utf8')).toBe('# operator edits\n');
    expect(readFileSync(join(target, 'untracked.txt'), 'utf8')).toBe('keep me\n');
  }, 30_000);

  test.each(['other branch', 'detached HEAD', 'colliding short ref'] as const)(
    'refuses %s before workflow execution without changing the checkout',
    async state => {
      const root = mkdtempSync(join(tmpdir(), 'archon-branch-reuse-'));
      cleanupPaths.push(root);
      const archonHome = join(root, 'home');
      mkdirSync(archonHome, { recursive: true });
      const repo = createRepo(root, true);
      const requestedBranch =
        state === 'colliding short ref' ? 'heads/feature/reuse' : 'feature/reuse';
      await runStarted(repo, archonHome, requestedBranch);
      const first = latestRun(archonHome);
      const target = first.working_path;
      writeFileSync(join(target, '.archon', 'config.yaml'), '# operator edits\n');
      writeFileSync(join(target, 'untracked.txt'), 'keep me\n');
      if (state !== 'colliding short ref') git(target, 'tag', 'feature/reuse');
      await runStarted(repo, archonHome, requestedBranch);
      const reused = latestRun(archonHome);
      expect(reused.id).not.toBe(first.id);
      expect(reused.working_path).toBe(target);
      if (state === 'other branch') git(target, 'switch', '-c', 'feature/other');
      else if (state === 'colliding short ref') {
        git(target, 'switch', '-c', 'feature/reuse');
        git(target, 'tag', 'feature/reuse');
      } else git(target, 'checkout', '--detach');
      const head = git(target, 'rev-parse', 'HEAD');
      const branch = git(target, 'rev-parse', '--symbolic-full-name', 'HEAD');
      const status = git(target, 'status', '--porcelain');

      await startRun(repo, archonHome, requestedBranch);
      expect(nodesStartedAfter(archonHome, reused.id)).toBe(0);
      expect(git(target, 'rev-parse', 'HEAD')).toBe(head);
      expect(git(target, 'rev-parse', '--symbolic-full-name', 'HEAD')).toBe(branch);
      expect(git(target, 'status', '--porcelain')).toBe(status);
      expect(readFileSync(join(target, '.archon', 'config.yaml'), 'utf8')).toBe(
        '# operator edits\n'
      );
      expect(readFileSync(join(target, 'untracked.txt'), 'utf8')).toBe('keep me\n');
    },
    30_000
  );
});
