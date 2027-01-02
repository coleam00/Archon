import { createLogger } from '@archon/paths';
import { exitedUnclassified } from './errors';
import { execFileAsync } from './exec';
import { recordFetch } from './fetch-time';
import { GIT_FETCH_TIMEOUT_MS } from './git-timeouts';
import type { RepoPath, WorktreePath } from './types';
import type { RepoWithRunner } from './worktree-command';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('git');
  return cachedLog;
}

/**
 * Run `git fetch` with `fetchArgs`. The engine fetches only here (`scripts/check-git-exec.ts`
 * refuses a fetch elsewhere, except in the files it lists with a reason).
 *
 * A fetch reads every worktree's admin entry and fails on one that another start has half
 * written. It also fails on a ref another fetch holds and on a dropped connection. All three
 * can clear within moments, so it is tried up to three times, 250 ms and then 500 ms apart, each
 * attempt under `timeout` ({@link GIT_FETCH_TIMEOUT_MS} when the caller names none). The last
 * failure is thrown unchanged.
 *
 * Which failures are repeated is read from the exit status. Git does not document it; this is
 * what git 2.54.0 does:
 * - 1: a half-written entry, or a ref another fetch holds;
 * - 128: a half-written entry when the fetch writes a local branch, or a dropped connection.
 *   Lasting failures exit 128 too, such as an unreachable remote, refused credentials or a
 *   missing ref, and are reported after the last attempt.
 *
 * A classified failure, such as a timeout or a path that holds no repository, is thrown at once.
 *
 * A fetch that succeeds is recorded here, so every caller's counts for `lastFetchedAt`. One run
 * through a caller's own runner is not: that is `archon update`, in the checkout Archon runs from.
 *
 * It does not use `waitOutGitLocks`, whose budget counts the step's own time: a fetch that ran
 * for a second before it met the entry would get no repeat.
 */
export async function fetchWithRetry(
  repo: RepoPath | WorktreePath,
  fetchArgs: string[],
  options?: { timeout?: number; env?: NodeJS.ProcessEnv }
): Promise<void>;
export async function fetchWithRetry(
  repo: RepoWithRunner,
  fetchArgs: string[],
  options?: { timeout?: number }
): Promise<void>;
export async function fetchWithRetry(
  repo: RepoPath | WorktreePath | RepoWithRunner,
  fetchArgs: string[],
  options: { timeout?: number; env?: NodeJS.ProcessEnv } = {}
): Promise<void> {
  const { timeout = GIT_FETCH_TIMEOUT_MS, env } = options;
  const { path, git }: RepoWithRunner =
    typeof repo === 'object' && 'git' in repo
      ? repo
      : {
          path: repo,
          git: (args, bound) =>
            execFileAsync('git', ['-C', repo, ...args], { timeout: bound, env }),
        };
  for (let attempt = 1; ; attempt++) {
    try {
      await git(['fetch', ...fetchArgs], timeout);
    } catch (error) {
      if (attempt === 3 || !exitedUnclassified(error, [1, 128])) throw error;
      getLog().warn({ err: error, repoPath: path, attempt }, 'git.fetch_retry');
      await new Promise(resolve => setTimeout(resolve, 250 * attempt));
      continue;
    }
    if (typeof repo === 'string') await recordFetch(repo, fetchArgs);
    return;
  }
}
