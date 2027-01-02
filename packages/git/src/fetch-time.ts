/**
 * When a remote's branch was last fetched into a repository.
 *
 * Git keeps no such time: a fetch that moves nothing writes no reflog entry, and `FETCH_HEAD`
 * is emptied by a failed fetch and overwritten by one of another branch. So `fetchWithRetry`,
 * which every fetch of Archon goes through, records its own: one small file per branch, or per
 * branch pattern of a whole-remote fetch, in the common git dir, which every linked worktree
 * shares. Git's reflogs cover what ran outside Archon: a clone, and a fetch or pull by hand that
 * moved the branch.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createLogger } from '@archon/paths';
import { isMissingPathError } from '@archon/paths/missing-path';
import { landingBranchRef } from './branch';
import { commitOf } from './commits';
import { execFileAsync } from './exec';
import type { BranchName, RepoPath, WorktreePath } from './types';
import { getGitCheckoutIdentity } from './worktree';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('git');
  return cachedLog;
}

/** What a whole-remote fetch records under, as git's default refspec names its branches. */
const EVERY_BRANCH = '*';

async function recordsFolder(repo: RepoPath | WorktreePath): Promise<string> {
  const { commonGitDir } = await getGitCheckoutIdentity(repo);
  return join(commonGitDir, 'archon-fetched');
}

/** `branches` is a branch or a pattern. Windows allows no `*` in a file name. */
const recordName = (remote: string, branches: string): string =>
  encodeURIComponent(`${remote}/${branches}`).replaceAll('*', '%2A');

/**
 * Record that the `git fetch` with these arguments succeeded just now, for each remote-tracking
 * branch or pattern it writes: those its refspecs name, else those the remote is configured
 * with. A record that cannot be written is logged and leaves the fetch a success: the time shown
 * is then an earlier one.
 */
export async function recordFetch(
  repo: RepoPath | WorktreePath,
  fetchArgs: readonly string[]
): Promise<void> {
  try {
    const [remote, ...named] = fetchArgs.filter(arg => !arg.startsWith('-'));
    if (remote === undefined) return;
    const refspecs = named.length > 0 ? named : await configuredRefspecs(repo, remote);
    const tracking = landingBranchRef(remote, '');
    const fetched = refspecs
      .map(refspec => refspec.split(':')[1] ?? '')
      .filter(destination => destination.startsWith(tracking))
      .map(destination => destination.slice(tracking.length));
    if (fetched.length === 0) return;
    const folder = await recordsFolder(repo);
    await mkdir(folder, { recursive: true });
    const now = new Date().toISOString();
    for (const branches of fetched) {
      const path = join(folder, recordName(remote, branches));
      const written = `${path}.${randomUUID()}.tmp`;
      await writeFile(written, now);
      // Renamed into place, so a reader never sees half a time.
      await rename(written, path);
    }
  } catch (error) {
    getLog().warn({ err: error as Error, repo, fetchArgs }, 'git.fetch_time_not_recorded');
  }
}

async function configuredRefspecs(
  repo: RepoPath | WorktreePath,
  remote: string
): Promise<string[]> {
  const { stdout } = await execFileAsync('git', [
    '-C',
    repo,
    'config',
    '--get-all',
    `remote.${remote}.fetch`,
  ]);
  return stdout.split(/\r?\n/);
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
    await recordedFetch(repo, remote, EVERY_BRANCH),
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
  branches: string
): Promise<number | undefined> {
  try {
    const path = join(await recordsFolder(repo), recordName(remote, branches));
    const time = Date.parse(await readFile(path, 'utf8'));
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
