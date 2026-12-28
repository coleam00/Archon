import { execFileAsync } from './exec';
import type { BranchName, RepoPath } from './types';
import { listWorktrees } from './worktree';

/**
 * Delete a local branch only while its tip is exactly `expected`: a compare-and-delete,
 * never a force delete. `update-ref -d <ref> <old>` makes Git itself refuse when the ref
 * moved, so a commit landing between the read and the delete is never lost. Unlike
 * `git branch -d`, `update-ref` would delete a checked-out branch, so that is refused first.
 */
export async function deleteBranchAt(
  repo: RepoPath,
  branch: BranchName,
  expected: string
): Promise<'deleted' | 'moved' | 'checked_out'> {
  if ((await listWorktrees(repo)).some(wt => wt.branch === branch)) return 'checked_out';
  const ref = `refs/heads/${branch}`;
  const before = await readBranchTip(repo, ref);
  if (before === null) return 'deleted';
  if (before !== expected) return 'moved';
  try {
    await execFileAsync('git', ['-C', repo, 'update-ref', '-d', ref, expected], {
      timeout: 10000,
    });
    return 'deleted';
  } catch (err) {
    const after = await readBranchTip(repo, ref);
    if (after === null) return 'deleted';
    if (after !== expected) return 'moved';
    throw new Error(`could not delete branch ${branch}: ${(err as Error).message}`, {
      cause: err,
    });
  }
}

/** The commit a local branch ref points at, or null when the ref does not exist. */
async function readBranchTip(repo: RepoPath, ref: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', repo, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`],
      { timeout: 10000 }
    );
    return stdout.trim();
  } catch (err) {
    // `rev-parse --verify --quiet` exits 1, silently, exactly when the ref is absent.
    const code = (err as { code?: number | string }).code;
    if (code === 1 || code === '1') return null;
    throw err;
  }
}
