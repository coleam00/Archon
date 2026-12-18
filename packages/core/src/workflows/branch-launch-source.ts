import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileAsync } from '@archon/git';
import { getArchonTempPath } from '@archon/paths';
import { PLUGIN_MANIFEST_FILE } from '@archon/plugin-manifest';
import { loadRepoConfig } from '../config/config-loader';

// Root packs and symlinks can pull in files anywhere in the commit.
async function canExportArchonDirectory(repo: string, commit: string): Promise<boolean> {
  const { stdout } = await execFileAsync(
    'git',
    ['ls-tree', '-rz', commit, '--', '.archon', PLUGIN_MANIFEST_FILE],
    { cwd: repo, maxBuffer: 256 * 1024 * 1024 }
  );
  // A file or gitlink named .archon has no descendants in the recursive tree listing.
  if (!stdout.includes('\t.archon/')) return false;
  return !stdout
    .split('\0')
    .some(entry => entry.startsWith('120000 ') || entry.endsWith(`\t${PLUGIN_MANIFEST_FILE}`));
}

export async function withBranchLaunchSource<T>(
  repo: string,
  branch: string,
  prepare: (snapshot: string) => Promise<T>
): Promise<T> {
  const { stdout } = await execFileAsync(
    'git',
    ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`],
    { cwd: repo }
  );
  const commit = stdout.trim();
  const temp = getArchonTempPath();
  await mkdir(temp, { recursive: true });
  const root = await mkdtemp(join(temp, 'branch-launch-'));
  try {
    const archive = join(root, 'source.tar');
    const snapshot = join(root, 'checkout');
    await mkdir(snapshot);
    const exportSource = async (...paths: string[]) => {
      const args = ['archive', '--format=tar', `--output=${archive}`, commit, '--', ...paths];
      await execFileAsync('git', args, { cwd: repo });
      await execFileAsync('tar', ['-xf', archive, '-C', snapshot]);
    };

    if (await canExportArchonDirectory(repo, commit)) {
      await exportSource('.archon');
      // The adopted branch can name a different command folder from the checkout.
      const { commands } = await loadRepoConfig(snapshot);
      if (commands?.folder && commands.folder !== '.archon/commands') await exportSource();
    } else {
      await exportSource();
    }
    return await prepare(snapshot);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
