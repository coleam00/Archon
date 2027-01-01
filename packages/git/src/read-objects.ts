import { shellWord } from '@archon/paths/shell-word';
import { exitedUnclassified, GitFailure } from './errors';
import { execFileAsync } from './exec';
import type { GitRunOptions } from './git-failure';

/**
 * Run a git command that only reads objects of `repo`, and return its stdout.
 *
 * Git finds objects through its pack table (`multi-pack-index`). When the table names packs
 * that are gone, git reports objects as missing that are in another pack. So a read that fails
 * runs once more without the table: when that works, the table is the cause, and the failure is
 * of kind `stale_pack_table` and names the command that repairs the clone. The second result is
 * not returned, because every other git in the clone, such as an agent's, would still fail.
 */
export async function readObjects(
  repo: string,
  args: readonly string[],
  options: GitRunOptions
): Promise<string> {
  const read = async (config: readonly string[]): Promise<string> =>
    (await execFileAsync('git', ['-C', repo, ...config, ...args], options)).stdout;
  try {
    return await read([]);
  } catch (error) {
    if (!exitedUnclassified(error, [1, 128])) throw error;
    try {
      await read(['-c', 'core.multiPackIndex=false']);
    } catch {
      // The table is not the cause: the first failure is the one to report.
      throw error;
    }
    throw new GitFailure(
      'stale_pack_table',
      `Git's pack table (multi-pack-index) in the clone at ${repo} is out of date, so git does ` +
        'not find objects that are there. Delete the table with ' +
        `\`${await deleteTableCommand(repo, options)}\`, then start again. Git reads the packs ` +
        'without it and writes a new one when it next packs the clone.',
      error
    );
  }
}

/** The worktrees of a clone share one table, so git says where it is. */
async function deleteTableCommand(repo: string, options: GitRunOptions): Promise<string> {
  const { stdout } = await execFileAsync(
    'git',
    [
      ...['-C', repo, 'rev-parse', '--path-format=absolute'],
      ...['--git-path', 'objects/pack/multi-pack-index'],
    ],
    options
  );
  const path = shellWord(stdout.replace(/\r?\n$/, ''));
  // Git writes the table read-only, which Remove-Item refuses without -Force.
  return process.platform === 'win32' ? `Remove-Item -Force -LiteralPath ${path}` : `rm -f ${path}`;
}
