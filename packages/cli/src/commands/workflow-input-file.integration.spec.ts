// @archon-test-isolated
/**
 * `workflow run --input-file name=path` supplies a declared input from a file's exact
 * contents, read by the CLI into the start's inputs: real git, real SQLite, the CLI in its
 * own process.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { archonDbPath, readArchonDb } from '../test-support/archon-db';

const CLI_PATH = resolve(import.meta.dir, '..', 'cli.ts');
const tempRoots: string[] = [];

afterEach(async () => {
  for (const root of tempRoots.splice(0)) await removeTempTree(root);
});

// Pauses at its only node, so the run's row holds its inputs without spawning a node:
// a shell node would receive a 500 KiB input as one environment string.
const TAKE = `name: take
description: take
inputs:
  big: { required: true }
nodes:
  - id: hold
    wait: { attention: hold, form: approval }
`;

// Over Linux's 128 KiB per-argument limit, with multi-byte text and a trailing newline
// that `$(cat file)` would strip.
const CONTENT = 'äöü line of a large work item\n'.repeat(16_000);

async function run(cmd: string[], cwd: string, env: Record<string, string> = {}) {
  const child = Bun.spawn(cmd, {
    cwd,
    env: { ...process.env, ...env },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

async function git(args: string[], cwd: string): Promise<void> {
  const result = await run(['git', ...args], cwd);
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
}

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'archon-input-file-')));
  tempRoots.push(root);
  const repo = join(root, 'repo');
  const archonHome = join(root, 'home');
  mkdirSync(join(repo, '.archon', 'workflows'), { recursive: true });
  writeFileSync(join(repo, '.archon', 'workflows', 'take.yaml'), TAKE);
  await git(['init', '-q', '-b', 'main'], repo);
  await git(['add', '.'], repo);
  await git(
    ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'init'],
    repo
  );
  const bigPath = join(root, 'big.txt');
  writeFileSync(bigPath, CONTENT);

  const cli = (args: string[]) =>
    run([process.execPath, CLI_PATH, ...args], repo, {
      WORKFLOW_ID: '',
      ARCHON_NODE_EXECUTION: '',
      ARCHON_TRIGGER_HOST: '',
      DATABASE_URL: '',
      ARCHON_HOME: archonHome,
    });
  const runs = (): { status: string; metadata: string }[] => {
    if (!existsSync(archonDbPath(archonHome))) return [];
    return readArchonDb(archonHome, database =>
      database
        .query<{ status: string; metadata: string }, []>(
          'SELECT status, metadata FROM remote_agent_workflow_runs'
        )
        .all()
    );
  };
  const added = await cli(['project', 'add', '--path', repo, '--name', 'take']);
  if (added.exitCode !== 0) throw new Error(`project add: ${added.stderr}`);
  return { root, repo, bigPath, cli, runs };
}

const recordedBig = (metadata: string): unknown =>
  (JSON.parse(metadata) as { inputs?: { big?: unknown } }).inputs?.big;

const start = ['workflow', 'run', '--workflow', 'take', '--project', 'take', '--no-worktree'];

describe('workflow run --input-file', () => {
  test('a run records a 500 KiB file whole, and does not need it once the command returns', async () => {
    const fx = await fixture();
    // Relative to --cwd, which defaults to the shell's directory: the repo.
    const result = await fx.cli([
      ...start,
      '--no-follow',
      '--json',
      '--input-file',
      'big=../big.txt',
    ]);
    expect(result.exitCode, result.stderr).toBe(0);
    const { runId } = JSON.parse(result.stdout) as { runId: string | null };
    if (runId === null) throw new Error(`Start admitted no run: ${result.stdout}`);
    rmSync(fx.bigPath);

    // Read the live run through the CLI, as an operator does: the detached executor is
    // still writing archon.db, and a second raw connection races its lock.
    const waited = await fx.cli(['workflow', 'wait', runId, '--json', '--timeout', '60']);
    expect(waited.exitCode, waited.stdout + waited.stderr).toBe(0);
    const got = await fx.cli(['workflow', 'get', runId, '--json']);
    expect(got.exitCode, got.stderr).toBe(0);
    const detail = JSON.parse(got.stdout) as {
      status: string;
      metadata: { inputs?: { big?: unknown }; error?: unknown };
    };
    expect(detail.status, String(detail.metadata.error ?? '')).toBe('paused');
    expect(detail.metadata.inputs?.big).toBe(CONTENT);
  }, 90_000);

  test('a relative path resolves from a subdirectory --cwd, on a dry run and a real run', async () => {
    const fx = await fixture();
    const briefs = join(fx.repo, 'briefs');
    mkdirSync(briefs);
    writeFileSync(join(briefs, 'item.txt'), 'the brief\n');
    const file = ['--cwd', briefs, '--input-file', 'big=item.txt'];

    // Only briefs/item.txt exists: reading <root>/item.txt would refuse the run.
    const dry = await fx.cli(['workflow', 'dry-run', 'take', ...file]);
    expect(dry.exitCode, dry.stderr).toBe(0);

    // A same-named root file must not win. Followed until the run pauses at its wait.
    writeFileSync(join(fx.repo, 'item.txt'), 'the root file\n');
    const real = await fx.cli([...start, ...file]);
    expect(real.exitCode, real.stderr).toBe(0);
    expect(recordedBig(fx.runs()[0]?.metadata ?? '{}')).toBe('the brief\n');
  }, 90_000);

  test('refuses a missing file or a name given twice before any run exists', async () => {
    const fx = await fixture();
    const missing = await fx.cli([...start, '--input-file', 'big=nope.txt']);
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr).toContain(
      `--input-file big cannot read '${join(fx.root, 'repo', 'nope.txt')}'`
    );

    const twice = await fx.cli([
      ...start,
      ...['--input', 'big=typed', '--input-file', `big=${fx.bigPath}`],
    ]);
    expect(twice.exitCode).not.toBe(0);
    expect(twice.stderr).toContain("'big' is given by both --input and --input-file");
    expect(fx.runs()).toEqual([]);
  }, 90_000);

  test('a run, a try and a dry run refuse a name no workflow can declare alike, and record nothing', async () => {
    const fx = await fixture();
    const given = ['--input', 'big=x', '--input', '1x=v'];
    const refused = await Promise.all([
      fx.cli([...start, ...given]),
      fx.cli(['workflow', 'try', '--workflow', 'take', '--project', 'take', ...given]),
      fx.cli(['workflow', 'dry-run', 'take', ...given]),
    ]);
    for (const { exitCode, stderr } of refused) {
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("Invalid input name '1x': a name must start with a letter");
    }
    const listed = await fx.cli(['trigger', 'list']);
    expect(JSON.parse(listed.stdout)).toEqual([]);
  }, 90_000);
});
