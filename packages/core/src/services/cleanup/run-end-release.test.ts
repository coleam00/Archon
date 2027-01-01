import { execFileAsync } from '@archon/git';
import { turnOffAutomaticMaintenance } from '@archon/paths/git-config-env';
import { trackTempRoots } from '@archon/paths/test-utils';
import { NO_RUN_HOLDS } from '@archon/workflows/test-utils';
import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mockWorkflowRun } from '../../test/mocks/workflow-run';
import { createRunEndRelease } from './run-end-release';

const trackTempRoot = trackTempRoots();

// Git estimates loose objects from `objects/17`, which gets two of these files' contents.
const FILES = 500;

test.each([
  ['packs the clone of its project', undefined, 0],
  ['leaves a clone alone whose own config turns maintenance off', 'false', FILES],
])('a run end %s, and no commit in the run does', async (_, ownSetting, looseLeft) => {
  const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-tidy-clone-')));
  const clone = join(root, 'clone');
  const worktree = join(root, 'run');
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_PARAMETERS: '' };
  turnOffAutomaticMaintenance(env);
  const git = async (cwd: string, ...args: string[]) =>
    (await execFileAsync('git', ['-C', cwd, ...args], { env })).stdout;
  const loose = async () => Number((await git(clone, 'count-objects')).split(' ')[0]);
  await mkdir(clone);
  await git(clone, 'init', '-q');
  for (const [key, value] of [
    ['user.name', 'T'],
    ['user.email', 't@e.invalid'],
    // The thresholds of git 2.54's repack and of the older `gc` task.
    ['maintenance.geometric-repack.auto', '1'],
    ['gc.auto', '1'],
    ...(ownSetting ? [['maintenance.auto', ownSetting]] : []),
  ])
    await git(clone, 'config', key, value);
  await git(clone, 'commit', '-q', '--allow-empty', '-m', 'base');
  await git(clone, 'worktree', 'add', '-q', '-b', 'run', worktree);
  await Promise.all(
    Array.from({ length: FILES }, (_, i) => writeFile(join(worktree, `f${i}`), `${i}\n`))
  );
  await git(worktree, 'add', '.');
  await git(worktree, 'commit', '-q', '-m', 'work');
  expect(await loose()).toBeGreaterThanOrEqual(FILES);

  // A run that changed nothing has its worktree removed before this.
  const run = { ...mockWorkflowRun, working_path: join(root, 'removed') };
  await createRunEndRelease({
    getWorkflowRun: async () => run,
    getCodebase: async () => ({
      id: 'codebase-789',
      name: 'clone',
      repository_url: null,
      default_cwd: clone,
      kind: 'repo',
      storage_key: null,
    }),
    getWorkflowRunsByIds: async () => [],
    listUnfinishedRuns: async () => [],
    ...NO_RUN_HOLDS,
  })(run.id);

  const left = await loose();
  if (looseLeft === 0) expect(left).toBe(0);
  else expect(left).toBeGreaterThanOrEqual(looseLeft);
});
