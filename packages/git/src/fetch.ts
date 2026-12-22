import { createLogger } from '@archon/paths';
import { exitedUnclassified } from './errors';
import { execFileAsync } from './exec';
import { GIT_FETCH_TIMEOUT_MS } from './git-timeouts';
import type { RepoPath, WorktreePath } from './types';
import type { RepoWithRunner } from './worktree-command';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('git');
  return cachedLog;
}

interface FetchOptions {
  /** The bound on each attempt; {@link GIT_FETCH_TIMEOUT_MS} when the caller names none. */
  timeout?: number;
  /** The fetch names a `refs/heads/...` destination. */
  writesLocalBranch?: boolean;
}

/**
 * Run `git fetch` with `fetchArgs`. The engine fetches only here (`scripts/check-git-exec.ts`
 * refuses a fetch elsewhere, except in the files it lists with a reason).
 *
 * A fetch reads every worktree's admin entry and fails on one that another start has half
 * written, and it fails on a ref another fetch holds. Both clear within milliseconds, so it is
 * tried up to three times, 250 ms and then 500 ms apart. The last failure is thrown unchanged.
 *
 * Which failures are repeated is read from the exit status. Git does not document it; this is
 * what git 2.54.0 does:
 * - a half-written entry exits 1, or 128 when the fetch writes a local branch;
 * - a ref another fetch holds exits 1;
 * - an unreachable remote, a missing repository, a missing ref and an unknown commit exit 128,
 *   so they are not called again.
 *
 * It does not use `waitOutGitLocks`, whose budget counts the step's own time: a fetch that ran
 * for a second before it met the entry would get no repeat.
 */
export async function fetchWithRetry(
  repo: RepoPath | WorktreePath,
  fetchArgs: string[],
  options?: FetchOptions & { env?: NodeJS.ProcessEnv }
): Promise<void>;
export async function fetchWithRetry(
  repo: RepoWithRunner,
  fetchArgs: string[],
  options?: FetchOptions
): Promise<void>;
export async function fetchWithRetry(
  repo: RepoPath | WorktreePath | RepoWithRunner,
  fetchArgs: string[],
  options: FetchOptions & { env?: NodeJS.ProcessEnv } = {}
): Promise<void> {
  const { timeout = GIT_FETCH_TIMEOUT_MS, env, writesLocalBranch = false } = options;
  const { path, git }: RepoWithRunner =
    typeof repo === 'object' && 'git' in repo
      ? repo
      : {
          path: repo,
          git: (args, bound) =>
            execFileAsync('git', ['-C', repo, ...args], { timeout: bound, env }),
        };
  const repeated = writesLocalBranch ? [1, 128] : [1];
  for (let attempt = 1; ; attempt++) {
    try {
      await git(['fetch', ...fetchArgs], timeout);
      return;
    } catch (error) {
      if (attempt === 3 || !exitedUnclassified(error, repeated)) throw error;
      getLog().warn({ err: error, repoPath: path, attempt }, 'git.fetch_retry');
      await new Promise(resolve => setTimeout(resolve, 250 * attempt));
    }
  }
}
