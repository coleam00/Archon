// @archon-test-isolated
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileAsync } from '@archon/git';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  createLandingBranch,
  LandingBranchCreateError,
  landingCreateCommand,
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

// The refusal's command must run as shown: a shell must not expand a valid branch name.
test('the create command keeps its values literal in a shell', async () => {
  const command = landingCreateCommand("WO 1's", 'feat/$USER', '/repos/my project').replace(
    '<start-point>',
    'main'
  );
  const { stdout } = await execFileAsync('bash', [
    '-c',
    `printf '%s\\n' ${command.slice('archon '.length)}`,
  ]);
  expect(stdout.split('\n')).toEqual([
    'workflow',
    'landing',
    '--cwd',
    '/repos/my project',
    '--item',
    "WO 1's",
    '--branch',
    'feat/$USER',
    '--from',
    'main',
    '',
  ]);
});
