/**
 * When a remote's branch was last fetched into a repository, whatever process fetched it.
 *
 * Git keeps no such time: a fetch that moves nothing writes no reflog entry, and `FETCH_HEAD`
 * is emptied by a failed fetch and overwritten by one of another branch. So `fetchBranch`
 * records its own, one small file per branch in the common git dir, which every linked worktree
 * shares. Git's reflogs cover what ran outside it: a clone, and a fetch or pull by hand that
 * moved the branch.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createLogger } from '@archon/paths';
import { isMissingPathError } from '@archon/paths/missing-path';
import { landingBranchRef } from './branch';
import { commitOf } from './commits';
import { execFileAsync } from './exec';
import type { BranchName, RepoPath } from './types';
import { getGitCheckoutIdentity } from './worktree';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('git');
  return cachedLog;
}

async function recordPath(repo: RepoPath, remote: string, branch: BranchName): Promise<string> {
  const { commonGitDir } = await getGitCheckoutIdentity(repo);
  return join(commonGitDir, 'archon-fetched', encodeURIComponent(`${remote}/${branch}`));
}

/**
 * Record that `branch` was fetched just now. A record that cannot be written is logged and
 * leaves the fetch a success: the time shown is then an earlier one.
 */
export async function recordFetch(
  repo: RepoPath,
  remote: string,
  branch: BranchName
): Promise<void> {
  try {
    const path = await recordPath(repo, remote, branch);
    await mkdir(dirname(path), { recursive: true });
    const written = `${path}.${randomUUID()}.tmp`;
    await writeFile(written, new Date().toISOString());
    // Renamed into place, so a reader never sees half a time.
    await rename(written, path);
  } catch (error) {
    getLog().warn({ err: error as Error, repo, remote, branch }, 'git.fetch_time_not_recorded');
  }
}

/**
 * When `branch` was last fetched from `remote`, or null when nothing here says. A fetch by hand
 * that found nothing new leaves no trace, so the time is then that of an earlier fetch.
 */
export async function lastFetchedAt(
  repo: RepoPath,
  remote: string,
  branch: BranchName
): Promise<Date | null> {
  const times = [
    await recordedFetch(repo, remote, branch),
    // Newest first: the last time the branch moved here.
    (await reflogTimes(repo, landingBranchRef(remote, branch)))[0],
    // A clone writes its only entry on the remote's HEAD. The oldest, since
    // `git remote set-head` adds entries without fetching a branch.
    (await reflogTimes(repo, landingBranchRef(remote, 'HEAD'))).at(-1),
  ].filter(time => time !== undefined);
  return times.length === 0 ? null : new Date(Math.max(...times));
}

async function recordedFetch(
  repo: RepoPath,
  remote: string,
  branch: BranchName
): Promise<number | undefined> {
  try {
    const time = Date.parse(await readFile(await recordPath(repo, remote, branch), 'utf8'));
    return Number.isNaN(time) ? undefined : time;
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}

/** The times of a ref's reflog entries, newest first; none when it has no reflog or is absent. */
async function reflogTimes(repo: RepoPath, ref: string): Promise<number[]> {
  // `git log` fails on a name it cannot resolve.
  if ((await commitOf(repo, ref)) === undefined) return [];
  const { stdout } = await execFileAsync('git', [
    '-C',
    repo,
    'log',
    '--walk-reflogs',
    '--no-show-signature',
    '--format=%gd',
    '--date=unix',
    ref,
    '--',
  ]);
  // Each line is `<ref>@{<seconds>}`.
  return [...stdout.matchAll(/@\{(\d+)\}$/gm)].map(([, seconds]) => Number(seconds) * 1000);
}
