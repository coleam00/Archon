import { lstat } from 'fs/promises';
import { join } from 'path';
import { isMissingPathError } from '@archon/paths/missing-path';
import { GitFailure, RemoteUnreadableError } from './errors';
import { inspectRemoteDefaultBranch } from './remote-branches';
import { createLogger } from '@archon/paths';
import { execFileAsync } from './exec';
import { fetchWithRetry } from './fetch';
import { GIT_TREE_TIMEOUT_MS } from './git-timeouts';
import type { RepoPath, BranchName, WorktreePath } from './types';
import { toBranchName } from './types';
import { runWorktreeCommand } from './worktree-command';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('git');
  return cachedLog;
}

/**
 * Where a landing (base) branch is read: the remote-tracking ref when the repository has a
 * remote, the local branch otherwise. A worktree is cut from it and a change is measured
 * against it, so the two agree on what the landing branch is.
 */
export function landingBranchRef(remote: string | null, branch: string): string {
  return remote === null ? `refs/heads/${branch}` : `refs/remotes/${remote}/${branch}`;
}

/**
 * Resolve the advertised remote default; never guess or use a stale cached HEAD. Naming a base
 * branch helps only when the remote was read and advertises none: a remote that could not be
 * read (`RemoteUnreadableError`) fails the fetch of a named base too.
 */
export async function getDefaultBranch(
  repoPath: RepoPath,
  remote = 'origin',
  env?: NodeJS.ProcessEnv
): Promise<BranchName> {
  const result = await inspectRemoteDefaultBranch({ kind: 'local', repoPath, remote, env });
  const problem = `Cannot detect default branch for ${repoPath}`;
  if (result.status === 'unavailable')
    throw new RemoteUnreadableError(
      'unclassified',
      `${problem}: ${result.evidence}`,
      result.failure
    );
  if (result.defaultBranch) return result.defaultBranch;
  throw new GitFailure(
    'default_branch_missing',
    `${problem}: ${remote}/HEAD is not known. ` +
      'Pass --base, set worktree.baseBranch in .archon/config.yaml, or set the codebase default_branch field.'
  );
}

/**
 * Count commits that would become unreachable if a local branch, its worktree and its
 * counterpart on `remote` were deleted. The worktree's own `HEAD` counts because a detached
 * one can hold commits the branch does not. Null means there is no worktree, or no remote.
 *
 * Every other local branch, remote branch, and tag is treated as a surviving
 * ref that can keep the candidate branch's commits reachable.
 */
export async function getUniqueCommitCount(
  repoPath: RepoPath,
  branchName: BranchName,
  remote: string | null,
  worktreePath: WorktreePath | null
): Promise<number> {
  try {
    const { stdout: refsOutput } = await execFileAsync(
      'git',
      [
        '-C',
        repoPath,
        'for-each-ref',
        '--format=%(refname)',
        'refs/heads',
        'refs/remotes',
        'refs/tags',
      ],
      { timeout: 10000 }
    );
    const deletedRefs = new Set([`refs/heads/${branchName}`]);
    if (remote !== null) deletedRefs.add(`refs/remotes/${remote}/${branchName}`);
    const survivingRefs = refsOutput
      .split('\n')
      .map(ref => ref.trim())
      .filter(ref => ref.length > 0 && !deletedRefs.has(ref));

    const { stdout: commitsOutput } = await execFileAsync(
      'git',
      [
        '-C',
        worktreePath ?? repoPath,
        'rev-list',
        branchName,
        ...(worktreePath ? ['HEAD'] : []),
        '--not',
        ...survivingRefs,
      ],
      { timeout: 15000 }
    );

    return commitsOutput.split('\n').filter(line => line.trim().length > 0).length;
  } catch (error) {
    const err = error as Error & { stderr?: string };
    getLog().error(
      { repoPath, branchName, remote, err, stderr: err.stderr },
      'unique_commit_count_failed'
    );
    throw new Error(`Failed to count unique commits for ${branchName}: ${err.message}`);
  }
}

/** The work removing a checkout would discard, by what shows it. */
export type RemovalWork = 'none' | 'status' | 'flagged_file';

/**
 * What work removing the checkout would discard. Removal must see untracked and
 * submodule changes regardless of user status settings, and edits to a file flagged
 * skip-worktree or assume-unchanged, which a plain status and `git worktree remove`
 * without `--force` both miss. A submodule alone does not count: without `--force`, Git
 * itself refuses to remove a worktree holding an initialized one.
 * A present flagged file wins over status changes: a refusal that names only the visible
 * changes would let an operator force the removal and lose the hidden edits with them.
 * Unlike `hasUncommittedChanges`, command failures propagate instead of becoming dirty evidence.
 * Strict: every untracked file is work, `worktree.copyFiles` copies included. Only merged
 * cleanup, which has ruled out an open PR, may let untouched copies go
 * (`readUncommittedWork` in `copy-record.ts`).
 */
export async function readRemovalWork(workingPath: RepoPath | WorktreePath): Promise<RemovalWork> {
  const status = await readRemovalStatus(workingPath);
  if ((await readIndexHiding(workingPath)).flaggedFile) return 'flagged_file';
  return status.length > 0 ? 'status' : 'none';
}

/**
 * Why removal keeps a checkout holding `work`, worded as a predicate of "the worktree".
 * The one wording every refusal for kept work uses; the flagged-file text says how to find
 * the hidden edits and that forcing the removal discards them.
 */
export function removalWorkReason(work: Exclude<RemovalWork, 'none'>): string {
  switch (work) {
    case 'status':
      return 'has uncommitted changes';
    case 'flagged_file':
      return (
        'has a file flagged skip-worktree or assume-unchanged, whose edits git status does not show; ' +
        'list flagged files with git ls-files -v (an S or a lowercase letter marks one) and preserve ' +
        'them first, because forcing the removal discards those edits'
      );
  }
}

/** The `git status --porcelain=v1 -z` output removal judges a checkout by. */
export async function readRemovalStatus(workingPath: RepoPath | WorktreePath): Promise<string> {
  const { stdout } = await execFileAsync(
    'git',
    [
      '-C',
      workingPath,
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      '--ignore-submodules=none',
    ],
    { timeout: GIT_TREE_TIMEOUT_MS }
  );
  return stdout;
}

/** What the index can hide from a plain status. */
export interface IndexHiding {
  /** A gitlink (mode 160000): its contents are invisible to the parent's status. */
  submodule: boolean;
  /** A skip-worktree or assume-unchanged entry whose path exists in the checkout. */
  flaggedFile: boolean;
}

/**
 * Read what the checkout's index hides from a plain status, from its
 * `ls-files -v --stage -z` records: `<flag> <mode> <sha> <stage>\t<path>`. Skip-worktree
 * is the flag `S`, assume-unchanged a lowercase flag letter. A flagged entry counts only
 * when its path exists: a sparse checkout marks every file outside its cone skip-worktree
 * with nothing on disk, and an absent file holds nothing removal could discard.
 */
export async function readIndexHiding(workingPath: RepoPath | WorktreePath): Promise<IndexHiding> {
  const { stdout } = await execFileAsync(
    'git',
    ['-C', workingPath, 'ls-files', '-v', '--stage', '-z'],
    // Enough for a large checkout's full index listing: tens of MB at worst.
    { timeout: GIT_TREE_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 }
  );
  const hiding: IndexHiding = { submodule: false, flaggedFile: false };
  for (const record of stdout.split('\0')) {
    if (record.length === 0) continue;
    if (record.startsWith('160000 ', 2)) hiding.submodule = true;
    // Sequential, stopping at the first present file: a sparse monorepo can list tens of
    // thousands of absent `S` entries.
    if (!hiding.flaggedFile && /^[Sa-z] /.test(record)) {
      hiding.flaggedFile = await pathExists(
        join(workingPath, record.slice(record.indexOf('\t') + 1))
      );
    }
  }
  return hiding;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    // ENOTDIR: the path runs through a regular file, so nothing exists at it. A sparse
    // checkout can hold an ignored file at the name of a directory it excluded.
    if (isMissingPathError(error) || (error as NodeJS.ErrnoException).code === 'ENOTDIR') {
      return false;
    }
    throw error;
  }
}

/**
 * Check if a git working directory has uncommitted changes
 *
 * Returns true on failures unless Git establishes that no repository exists.
 */
export async function hasUncommittedChanges(
  workingPath: RepoPath | WorktreePath
): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', workingPath, 'status', '--porcelain'], {
      timeout: GIT_TREE_TIMEOUT_MS,
    });
    return stdout.trim().length > 0;
  } catch (error) {
    const err = error as Error & { code?: string };

    if (error instanceof GitFailure && error.kind === 'not_repository') {
      getLog().debug({ workingPath }, 'repository_absent_no_uncommitted_changes');
      return false;
    }

    // FAIL-SAFE: For any other error, assume changes exist to prevent data loss
    // This is intentionally conservative - better to block cleanup than lose work
    getLog().error(
      { workingPath, err, code: err.code },
      'uncommitted_changes_check_failed_assuming_dirty'
    );
    return true;
  }
}

/**
 * Check if a branch has been merged into main.
 *
 * Returns false for a confirmed non-repository; other failures propagate.
 */
export async function isBranchMerged(
  repoPath: RepoPath,
  branchName: BranchName,
  mainBranch: BranchName
): Promise<boolean> {
  try {
    const stdout = await runWorktreeCommand(repoPath, {
      run: 'list-merged-branches',
      into: mainBranch,
    });
    const mergedBranches = stdout.split('\n').map(b => b.trim().replace(/^\* /, ''));
    return mergedBranches.includes(branchName);
  } catch (error) {
    const err = error as Error & { code?: string; stderr?: string };
    if (error instanceof GitFailure && error.kind === 'not_repository') return false;

    // Unexpected errors (permission denied, corruption) - propagate so callers can report
    getLog().error({ err: error, repoPath, branchName, mainBranch }, 'branch_merge_check_failed');
    throw new Error(
      `Failed to check if ${branchName} is merged into ${mainBranch}: ${err.message}`,
      { cause: error }
    );
  }
}

/**
 * Check if a branch is patch-equivalent to the upstream (e.g. squash-merged).
 *
 * Uses `git cherry <upstream> <branch>` which lists branch commits not in upstream:
 *   - `- <sha>` means the patch IS already in upstream (squash-merged / cherry-picked)
 *   - `+ <sha>` means the patch is NOT in upstream (genuinely unmerged)
 *
 * Returns true if every reported commit is patch-equivalent and no merge commit
 * lies outside the base history. `git cherry` omits merge commits, which can hold
 * unpublished conflict resolutions even when every parent is already integrated.
 *
 * A confirmed non-repository returns false unless the caller requires errors
 * to surface. Other failures always propagate.
 */
export async function isPatchEquivalent(
  repoPath: RepoPath | WorktreePath,
  branchName: BranchName | 'HEAD',
  baseRef: string,
  options: { throwOnExpectedError?: boolean } = {}
): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', repoPath, 'cherry', baseRef, branchName], {
      timeout: 15000,
    });
    const lines = stdout.split('\n').filter(line => line.trim());
    if (lines.some(line => !line.startsWith('-'))) return false;
    const { stdout: merges } = await execFileAsync(
      'git',
      ['-C', repoPath, 'rev-list', '--merges', '--max-count=1', branchName, `^${baseRef}`],
      { timeout: 15000 }
    );
    return merges.trim().length === 0;
  } catch (error) {
    const err = error as Error & { code?: string; stderr?: string };
    if (
      error instanceof GitFailure &&
      error.kind === 'not_repository' &&
      !options.throwOnExpectedError
    )
      return false;

    getLog().error(
      { err: error, repoPath, branchName, baseRef },
      'branch.patch_equivalent_check_failed'
    );
    throw new Error(
      `Failed to check if ${branchName} is patch-equivalent to ${baseRef}: ${err.message}`,
      { cause: error }
    );
  }
}

/**
 * Check if a ref is an ancestor of HEAD in the given working directory.
 *
 * Returns true if ancestorRef is an ancestor of HEAD (worktree is based on that branch).
 * Returns false if it is not (base branch mismatch detected).
 * A confirmed non-repository returns false; missing refs and other failures
 * propagate so callers can distinguish a mismatch from an unverifiable check.
 */
export async function isAncestorOf(
  workingPath: RepoPath | WorktreePath,
  ancestorRef: string
): Promise<boolean> {
  try {
    await execFileAsync('git', [
      '-C',
      workingPath,
      'merge-base',
      '--is-ancestor',
      ancestorRef,
      'HEAD',
    ]);
    return true;
  } catch (error) {
    const err = error as Error & { code?: number | string; stderr?: string };
    // exit code 1 = not an ancestor — expected case
    if (error instanceof GitFailure && error.code === 1) return false;
    if (error instanceof GitFailure && error.kind === 'not_repository') return false;

    getLog().error({ err: error, workingPath, ancestorRef }, 'branch.ancestor_check_failed');
    throw new Error(
      `Failed to check if ${ancestorRef} is ancestor of HEAD at ${workingPath}: ${(err as Error).message}`,
      { cause: error }
    );
  }
}

/**
 * Whether `rev` (a branch ref, or a worktree's `HEAD`) is `headSha` or an ancestor
 * of it, i.e. whether a PR whose head is `headSha` carried every commit on `rev`.
 * `workingPath` is the checkout the revision is read in.
 *
 * The head commit may have been pushed from elsewhere (a bot fix, a maintainer
 * push) and never fetched here, so when the object is missing it is fetched by
 * SHA from `remote` first. A failed fetch or an unanswerable ancestry check
 * throws: the caller cannot tell "no" from "unknown" and must not guess.
 */
export async function isRevCoveredBy(
  workingPath: RepoPath | WorktreePath,
  rev: string,
  headSha: string,
  remote: string
): Promise<boolean> {
  if (!(await hasCommitObject(workingPath, headSha))) {
    try {
      await fetchWithRetry(workingPath, ['--no-tags', remote, headSha], { timeout: 60000 });
    } catch (error) {
      throw new GitFailure(
        'coverage_fetch',
        `Failed to fetch PR head ${headSha} from ${remote}: ${(error as Error).message}`,
        error
      );
    }
  }
  return isCommitAncestor(workingPath, rev, headSha);
}

/** Exit status of `git cat-file -e <sha>^{commit}`: 0 means the commit is here. */
async function hasCommitObject(repoPath: RepoPath | WorktreePath, sha: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['-C', repoPath, 'cat-file', '-e', `${sha}^{commit}`], {
      timeout: 10000,
    });
    return true;
  } catch {
    // Any non-zero exit sends us to the fetch, which fails loudly if the
    // repository itself is the problem.
    return false;
  }
}

/**
 * Whether `ancestor` is reachable from `descendant` (a commit counts as its own
 * ancestor). Read from `git merge-base --is-ancestor`'s exit status: 0 yes, 1 no.
 * Anything else throws. Kept apart from `isAncestorOf`, which maps a missing ref to
 * false: here false means "unmerged work", and cleanup must not reach it by guessing.
 */
async function isCommitAncestor(
  repoPath: RepoPath | WorktreePath,
  ancestor: string,
  descendant: string
): Promise<boolean> {
  try {
    await execFileAsync(
      'git',
      ['-C', repoPath, 'merge-base', '--is-ancestor', ancestor, descendant],
      {
        timeout: 10000,
      }
    );
    return true;
  } catch (error) {
    const err = error as Error & { code?: number | string };
    if (err.code === 1 || err.code === '1') return false;
    throw new GitFailure(
      'coverage_ancestry',
      `Failed to check whether ${ancestor} is an ancestor of ${descendant} at ${repoPath}: ${err.message}`,
      error
    );
  }
}

/** Git's exit status for `symbolic-ref --quiet` when HEAD is detached. */
function isDetachedHeadExit(error: unknown): boolean {
  const code = (error as { code?: number | string }).code;
  return code === 1 || code === '1';
}

/**
 * The checked-out branch as Git displays it (`symbolic-ref --short`): an unborn branch
 * reads as its name, and a branch that shares a tag's name reads `heads/<name>`.
 *
 * Returns null only for Git's detached-HEAD result. Other failures (missing path, not a
 * repository, timeout) throw, so a caller can tell a detached checkout from an unreadable
 * one. For an exact local branch ref, use `getCurrentBranchStrict`.
 */
export async function getCurrentBranch(
  workingPath: RepoPath | WorktreePath
): Promise<BranchName | null> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      'git',
      ['-C', workingPath, 'symbolic-ref', '--quiet', '--short', 'HEAD'],
      { timeout: 10000 }
    ));
  } catch (error) {
    if (isDetachedHeadExit(error)) return null;
    throw new Error(
      `Failed to read the current branch at ${workingPath}: ${(error as Error).message}`,
      { cause: error }
    );
  }
  const branch = stdout.trim();
  if (!branch) throw new Error(`Git returned no branch for checkout ${workingPath}`);
  return toBranchName(branch);
}

/**
 * Read the checked-out branch for an ownership decision.
 *
 * Unlike `getCurrentBranch`, which returns Git's display label (`heads/main` when a tag
 * shares the branch's name), this returns the exact local branch from `refs/heads/`
 * (`main`), and refuses a HEAD that points anywhere else. Like it, this returns `null`
 * only for Git's detached-HEAD result and throws on other failures.
 */
export async function getCurrentBranchStrict(
  workingPath: RepoPath | WorktreePath
): Promise<BranchName | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', workingPath, 'symbolic-ref', '--quiet', 'HEAD'],
      { timeout: 10000 }
    );
    const ref = stdout.trim();
    if (!ref.startsWith('refs/heads/')) {
      throw new Error(`HEAD refers to '${ref}', not a local branch`);
    }
    const branch = ref.slice('refs/heads/'.length);
    if (!branch) {
      throw new Error(`Git returned no branch for checkout ${workingPath}`);
    }
    return toBranchName(branch);
  } catch (error) {
    if (isDetachedHeadExit(error)) return null;
    const err = error as Error;
    throw new Error(`Failed to inspect the current branch at ${workingPath}: ${err.message}`, {
      cause: error,
    });
  }
}

/** Verify an exact local branch ref without treating Git failures as absence. */
export async function localBranchExists(
  repoPath: RepoPath,
  branchName: BranchName
): Promise<boolean> {
  try {
    return await refExists(repoPath, `refs/heads/${branchName}`);
  } catch (error) {
    const err = error as Error;
    throw new Error(
      `Failed to verify local branch '${branchName}' at ${repoPath}: ${err.message}`,
      { cause: error }
    );
  }
}

async function refExists(repoPath: RepoPath, ref: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['-C', repoPath, 'show-ref', '--verify', '--quiet', ref], {
      timeout: 10000,
    });
    return true;
  } catch (error) {
    const err = error as Error & { code?: number | string };
    if (err.code === 1 || err.code === '1') return false;
    throw error;
  }
}

/**
 * Count how many local commits on the current branch are ahead of `origin/<branch>`.
 *
 * Returns 0 if origin/<branch> doesn't exist, on detached HEAD, or any error.
 * Used by the post-message reminder to report unpushed work in `source/` —
 * "I don't know" is reported as zero so the reminder stays silent rather than
 * spuriously warning.
 */
export async function countCommitsAhead(
  workingPath: RepoPath | WorktreePath,
  branch: BranchName
): Promise<number> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', workingPath, 'rev-list', '--count', `origin/${branch}..HEAD`],
      { timeout: 10000 }
    );
    const n = parseInt(stdout.trim(), 10);
    return Number.isFinite(n) ? n : 0;
  } catch (error) {
    // Expected: origin/<branch> missing, detached HEAD, not a git repo.
    // Unexpected (permission denied, timeout, git corruption): same safe default
    // (0 keeps the reminder silent), but log so it's visible during triage.
    getLog().debug({ workingPath, branch, err: error as Error }, 'count_commits_ahead_failed');
    return 0;
  }
}

/**
 * Count commits reachable from `revs` (a worktree's `HEAD`, a branch ref) that none of
 * `tips` reaches. A tip this clone lacks covers nothing. Throws when git cannot answer,
 * an unknown rev included, so a caller deciding whether deletion loses work never reads
 * an error as zero.
 */
export async function countCommitsNotReachedBy(
  workingPath: RepoPath | WorktreePath,
  revs: readonly string[],
  tips: readonly string[]
): Promise<number> {
  if (revs.length === 0) return 0;
  try {
    // `--ignore-missing` lets a tip this clone lacks pass; it would pass an unknown rev
    // too, so the revs are resolved first.
    await execFileAsync(
      'git',
      ['-C', workingPath, 'rev-parse', ...revs.map(rev => `${rev}^{commit}`)],
      {
        timeout: 10000,
      }
    );
    const { stdout } = await execFileAsync(
      'git',
      ['-C', workingPath, 'rev-list', '--count', '--ignore-missing', '--stdin'],
      { timeout: 10000, input: [...revs, '--not', ...tips].join('\n') }
    );
    return parseInt(stdout.trim(), 10);
  } catch (error) {
    throw new Error(
      `Failed to count unpushed commits on ${revs.join(', ')} at ${workingPath}: ${(error as Error).message}`,
      { cause: error }
    );
  }
}

/**
 * Get the last commit date for a repository or worktree.
 *
 * Returns null for a confirmed non-repository or absent HEAD. Other failures
 * propagate.
 */
export async function getLastCommitDate(
  workingPath: RepoPath | WorktreePath
): Promise<Date | null> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', workingPath, 'log', '-1', '--format=%ci']);
    const trimmed = stdout.trim();
    if (!trimmed) return null;
    const date = new Date(trimmed);
    if (isNaN(date.getTime())) {
      getLog().warn({ workingPath, rawDate: trimmed }, 'invalid_commit_date_format');
      return null;
    }
    return date;
  } catch (error) {
    const err = error as Error & { code?: string; stderr?: string };
    if (error instanceof GitFailure && error.kind === 'not_repository') return null;
    try {
      await execFileAsync('git', ['-C', workingPath, 'rev-parse', '--verify', '--quiet', 'HEAD'], {
        timeout: 10000,
      });
    } catch (inspectionError) {
      if (inspectionError instanceof GitFailure && inspectionError.code === 1) return null;
    }

    // Unexpected errors (permission denied, corruption) - propagate
    getLog().error({ err: error, workingPath }, 'last_commit_date_check_failed');
    throw new Error(`Failed to get last commit date for ${workingPath}: ${err.message}`, {
      cause: error,
    });
  }
}
