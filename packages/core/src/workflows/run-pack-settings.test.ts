import { execFileAsync } from '@archon/git';
import { trackTempRoots } from '@archon/paths/test-utils';
import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { worktreeSettingFiles } from './run-pack-settings';

const trackTempRoot = trackTempRoots();

test('a settings file git cannot read on the base commit is not reported as absent', async () => {
  const clone = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-setting-files-')));
  const git = async (...args: string[]) =>
    (
      await execFileAsync('git', [
        ...['-C', clone, '-c', 'user.name=T', '-c', 'user.email=t@e.invalid'],
        ...args,
      ])
    ).stdout.trim();
  await git('init', '-q');
  await mkdir(join(clone, 'policy'));
  await writeFile(join(clone, 'policy', 'new.md'), 'rule\n');
  await git('add', '.');
  await git('commit', '-q', '-m', 'base');
  const files = worktreeSettingFiles(clone, { commit: await git('rev-parse', 'HEAD') });

  expect(await files.alsoHas?.('policy/new.md')).toBe(true);
  expect(await files.alsoHas?.('policy')).toBe(false);
  expect(await files.alsoHas?.('policy/old.md')).toBe(false);
  const tree = await git('rev-parse', 'HEAD:policy');
  await rm(join(clone, '.git', 'objects', tree.slice(0, 2), tree.slice(2)), { force: true });
  await expect(files.alsoHas?.('policy/new.md')).rejects.toThrow();
});
