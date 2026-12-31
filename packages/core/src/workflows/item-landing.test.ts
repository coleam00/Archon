// @archon-test-isolated
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileAsync } from '@archon/git';
import { removeTempTree } from '@archon/paths/test-utils';
import { shellWord } from '@archon/paths/shell-word';
import {
  createLandingBranch,
  LandingBranchCreateError,
  landingCreateCommand,
  resolveRunLanding,
} from './item-landing';

let root: string;
const previousHome = process.env.ARCHON_HOME;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'archon-item-landing-'));
  process.env.ARCHON_HOME = join(root, 'home');
});
afterEach(async () => {
  if (previousHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = previousHome;
  await removeTempTree(root);
});

// Creating a landing branch takes the remote a run would use, so a project without one refuses.
test('creating a landing branch refuses a folder project and a project with no remote', async () => {
  const folder = { kind: 'folder' as const, name: 'notes', default_cwd: root };
  await expect(createLandingBranch(folder, 'feat/x', 'main')).rejects.toBeInstanceOf(
    LandingBranchCreateError
  );

  const repo = join(root, 'repo');
  await execFileAsync('git', ['init', '-q', '-b', 'main', repo]);
  const unpushed = { kind: 'repo' as const, name: 'solo', default_cwd: repo };
  await expect(createLandingBranch(unpushed, 'feat/x', 'main')).rejects.toBeInstanceOf(
    LandingBranchCreateError
  );
});

// `start_point` tells the caller to name another start point, so git failing must not read as one.
test('a start point that names no commit is not a repository git cannot read', async () => {
  const remote = join(root, 'remote.git');
  const repo = join(root, 'repo');
  await execFileAsync('git', ['init', '-q', '--bare', remote]);
  await execFileAsync('git', ['init', '-q', repo]);
  await execFileAsync('git', ['-C', repo, 'remote', 'add', 'origin', remote]);
  const project = { kind: 'repo' as const, name: 'app', default_cwd: repo };
  await expect(createLandingBranch(project, 'feat/x', 'missing')).rejects.toMatchObject({
    name: 'LandingBranchCreateError',
    problem: 'start_point',
  });

  // Its object exists but is damaged, so git fails on the lookup alone.
  const { stdout } = await execFileAsync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], {
    input: 'x',
  });
  const oid = stdout.trim();
  const object = join(repo, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
  await rm(object);
  await writeFile(object, 'damaged');
  await expect(createLandingBranch(project, 'feat/x', oid)).rejects.toMatchObject({
    name: 'GitFailure',
    code: 128,
  });
});

// A run start reads its landing branch on a remote that may hold thousands of refs; the
// server must be asked for branches only, which a positional ref pattern does not do.
test('checking a landing branch asks the server for branches only', async () => {
  const remote = join(root, 'remote.git');
  const repo = join(root, 'repo');
  const git = (cwd: string, ...args: string[]) =>
    execFileAsync('git', ['-C', cwd, '-c', 'user.email=t@e.com', '-c', 'user.name=T', ...args]);
  await execFileAsync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  await execFileAsync('git', ['init', '-q', '-b', 'main', repo]);
  await git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
  await git(repo, 'tag', 'v1');
  await git(repo, 'remote', 'add', 'origin', `file://${remote}`);
  await git(repo, 'push', '-q', 'origin', 'main', 'main:feature', 'main:refs/pull/1/head', 'v1');

  const trace = join(root, 'packets.log');
  const item = { id: 'item-1', projectKey: 'app', key: 'WO-1' };
  const landing = await resolveRunLanding(
    {
      getItemLanding: async () => ({
        branch: 'feature',
        recordedAt: new Date(0).toISOString(),
        fromRun: null,
      }),
      listItemLinks: async () => [],
      getProjectByKey: async () => null,
    },
    { kind: 'repo', name: 'app', default_cwd: repo },
    item,
    {
      remoteIdentity: async () => ({
        user: 'none',
        env: {
          ...process.env,
          GIT_TRACE_PACKET: trace,
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'protocol.version',
          GIT_CONFIG_VALUE_0: '2',
        },
      }),
    }
  );

  expect(landing?.branch).toBe('feature');
  const packets = await readFile(trace, 'utf8');
  expect(packets).toContain('ref-prefix refs/heads/');
  expect(packets).not.toContain('refs/pull/');
  expect(packets).not.toContain('refs/tags/');
});

// A recorded name git refuses as a branch is refused as the caller's error, before the remote is read.
test('creating a landing branch refuses a name git does not accept as a branch', async () => {
  const repo = join(root, 'repo');
  await execFileAsync('git', ['init', '-q', '-b', 'main', repo]);
  await execFileAsync('git', ['-C', repo, 'remote', 'add', 'origin', join(root, 'missing.git')]);
  const project = { kind: 'repo' as const, name: 'app', default_cwd: repo };
  const refusal = createLandingBranch(project, 'feat/*', 'main');
  await expect(refusal).rejects.toBeInstanceOf(LandingBranchCreateError);
  await expect(refusal).rejects.toThrow("'feat/*' is not a valid branch name");
});

// The command reads the remote as the operator who runs it, not as a run's user.
test('creating a landing branch on an unreadable remote does not advise connecting GitHub', async () => {
  const repo = join(root, 'repo');
  await execFileAsync('git', ['init', '-q', '-b', 'main', repo]);
  await execFileAsync('git', ['-C', repo, 'remote', 'add', 'origin', join(root, 'missing.git')]);
  const project = { kind: 'repo' as const, name: 'app', default_cwd: repo };
  const refusal = createLandingBranch(project, 'feat/x', 'main');
  await expect(refusal).rejects.toThrow("remote 'origin' could not be read: git ls-remote");
  await expect(refusal).rejects.not.toThrow('auth github');
});

// The refusal's command must run as shown in the operator's shell (PowerShell on Windows, sh
// elsewhere): the shell must not expand a valid branch name. A script that prints its argv
// stands in for archon, so the test reads exactly the words the shell hands a native command.
test('the create command keeps its values literal in the shell', async () => {
  const command = landingCreateCommand('my project', "WO 1's", 'feat/$USER').replace(
    '<start-point>',
    'main'
  );
  const printArgv = join(root, 'print-argv.js');
  await writeFile(printArgv, 'for (const arg of process.argv.slice(2)) console.log(arg);\n');
  const archon = `${shellWord(process.execPath)} ${shellWord(printArgv)}`;
  const { stdout } =
    process.platform === 'win32'
      ? await execFileAsync('powershell', [
          '-NoProfile',
          '-Command',
          `& ${`${archon}${command.slice('archon'.length)}`}`,
        ])
      : await execFileAsync('bash', ['-c', `${archon}${command.slice('archon'.length)}`]);
  expect(stdout.split(/\r?\n/)).toEqual([
    'landing',
    'record',
    '--project',
    'my project',
    '--item',
    "WO 1's",
    '--branch',
    'feat/$USER',
    '--from',
    'main',
    '',
  ]);
});
