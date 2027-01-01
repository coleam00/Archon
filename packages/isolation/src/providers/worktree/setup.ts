/**
 * What a new worktree needs beyond its checkout: the project's submodules, `copyFiles`,
 * `linkFiles` and `postCreate`, for a run's own worktree and for a copy of its checkout.
 */

import { access } from 'fs/promises';
import { join } from 'path';

import {
  execFileAsync,
  recordUntrackedCopies,
  refreshWorktreeIndex,
  toWorktreePath,
} from '@archon/git';
import type { RepoPath } from '@archon/git';
import { validateWorktreeConfig } from '../../worktree-config';
import { IsolationFailure } from '../../errors';
import { copyWorktreeFiles } from '../../worktree-copy';
import { assertLinkFilesSupported, linkWorktreeFiles } from '../../worktree-link';
import type {
  IsolationRequest,
  RepoConfigLoader,
  WorktreeCreateConfig,
  WorktreeSetupExecutor,
} from '../../types';
import { copyWarning, linkWarning } from './setup-warnings';
import { getLog } from './shared';

/** The worktree a setup runs in, and where what Git does not have comes from. */
export interface WorktreeSetupTarget extends Pick<IsolationRequest, 'codebaseId'> {
  /** The request's `remoteEnv`, for submodules. Required, so that no caller leaves it out unseen. */
  remoteEnv: IsolationRequest['remoteEnv'];
  /** The registered checkout: what `linkFiles` lead to. */
  repoPath: RepoPath;
  /** The checkout `copyFiles` are copied from. */
  copyFrom: string;
  worktreePath: string;
}

/** The `worktree` block at `configRoot`, refused when its setup could not run. */
export async function loadSetupConfig(
  configRoot: string,
  repoPath: RepoPath,
  loadConfig: RepoConfigLoader,
  setupExecutor: WorktreeSetupExecutor | undefined
): Promise<WorktreeCreateConfig | null> {
  const repoConfig = await loadRepoConfig(configRoot, loadConfig);
  validateWorktreeConfig(repoConfig, repoPath);
  // Here, not in validateWorktreeConfig: core's global config load calls that,
  // and a Windows refusal there would stop every config load.
  assertLinkFilesSupported(repoConfig?.linkFiles);
  if (repoConfig?.postCreate?.length && !setupExecutor) {
    throw new Error('worktree.postCreate requires a worktree setup executor');
  }
  return repoConfig;
}

async function loadRepoConfig(
  repoPath: string,
  loadConfig: RepoConfigLoader
): Promise<WorktreeCreateConfig | null> {
  try {
    return await loadConfig(repoPath);
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, repoPath }, 'repo_config_load_failed');
    throw new Error(`Failed to load config: ${err.message}`, { cause: error });
  }
}

/**
 * Run a project's worktree setup in `worktreePath`, a throwaway copy of the run's checkout at
 * `copyFrom`. `copyFiles` come from that checkout, since the run may have changed one;
 * `linkFiles` lead to the registered checkout, as in every worktree. Returns a warning for
 * each configured file the copy goes without.
 */
export async function setUpWorktreeCopy(
  { configRoot, ...target }: WorktreeSetupTarget & { configRoot: string },
  loadConfig: RepoConfigLoader,
  setupExecutor: WorktreeSetupExecutor
): Promise<string[]> {
  const config = await loadSetupConfig(configRoot, target.repoPath, loadConfig, setupExecutor);
  return finishWorktreeSetup(target, config, setupExecutor);
}

/**
 * Turn a freshly added worktree into a checkout a run can start from. Returns a warning
 * for each configured file it goes without.
 */
export async function finishWorktreeSetup(
  { codebaseId, remoteEnv, repoPath, copyFrom, worktreePath }: WorktreeSetupTarget,
  worktreeConfig: WorktreeCreateConfig | null,
  setupExecutor?: WorktreeSetupExecutor
): Promise<string[]> {
  // Initialize submodules unless explicitly opted out. The check is free
  // when `.gitmodules` is absent (access-based short-circuit), so repos
  // without submodules pay nothing. Default-on matches git's own intent
  // with `clone --recurse-submodules` / `submodule.recurse`.
  if (worktreeConfig?.initSubmodules !== false) {
    await initSubmodules(worktreePath, remoteEnv);
  }

  const { copied, warnings: copyWarnings } = await copyConfiguredFiles(
    copyFrom,
    worktreePath,
    worktreeConfig?.copyFiles ?? []
  );
  // Before postCreate, so a setup command that edits a copy leaves it counted as work.
  await recordUntrackedCopies(toWorktreePath(worktreePath), copyFrom, copied);
  // Before postCreate, so a setup command (a cache warm-up) writes into the shared path.
  const linkWarnings = await linkConfiguredFiles(
    repoPath,
    worktreePath,
    worktreeConfig?.linkFiles ?? []
  );

  if (worktreeConfig?.postCreate?.length && setupExecutor) {
    await setupExecutor({
      workingPath: worktreePath,
      canonicalRepoPath: repoPath,
      codebaseId,
      commands: worktreeConfig.postCreate,
      timeout: worktreeConfig.postCreateTimeout ?? 300_000,
    });
  }

  // Last, so the refresh sees the tree the rest of setup leaves, and while the
  // setup lock is still held: no adopter can start git work in the checkout
  // and contend with the refresh for the index lock.
  await refreshIndex(worktreePath);
  return [...copyWarnings, ...linkWarnings];
}

/**
 * Refresh the index of a worktree this provider just created, once, so checkout
 * observation at each node start does not re-hash the whole tree (see
 * `refreshWorktreeIndex`). A failure leaves observations correct but slower, so it is
 * logged and creation continues.
 */
async function refreshIndex(worktreePath: string): Promise<void> {
  try {
    await refreshWorktreeIndex(toWorktreePath(worktreePath));
  } catch (err) {
    getLog().warn({ err: err as Error, worktreePath }, 'worktree.index_refresh_failed');
  }
}

/**
 * Copy the files the operator listed under `worktree.copyFiles`, returning the
 * destinations copied and a warning for each copy that failed or was refused. A copy of
 * a file the repository does not ignore shows as untracked; the caller records it so
 * merged cleanup does not count it as work while it stays unchanged
 * (`recordUntrackedCopies` in `@archon/git`).
 *
 * `.archon` used to be copied unconditionally, because it was the only way a
 * workflow's own commands and scripts could be seen from inside the worktree it
 * executed against. That is now handled by the run's own source capture
 * (`@archon/workflows` `workflow-source.ts`), which keeps the source outside the
 * target entirely. The implicit copy is gone because it was never scoped to
 * executable source: it also carried `.archon/.env`, cross-run `state/`, and any
 * other ignored content, overwrote the worktree's own tracked `.archon` files, and
 * put all of it into the target's `git status` and its validators' inputs.
 *
 * An operator who still wants `.archon` (or anything else) in a worktree lists it
 * under `worktree.copyFiles`, which is unchanged and still honored verbatim.
 */
async function copyConfiguredFiles(
  canonicalRepoPath: string,
  worktreePath: string,
  configuredFiles: string[]
): Promise<{ copied: string[]; warnings: string[] }> {
  // Only what the operator explicitly configured. Set deduplicates a repeated entry.
  const copyFiles = [...new Set(configuredFiles)];
  if (copyFiles.length === 0) return { copied: [], warnings: [] };

  const { copied, problems } = await copyWorktreeFiles(canonicalRepoPath, worktreePath, copyFiles);
  if (copied.length > 0) {
    getLog().debug({ worktreePath, copiedCount: copied.length }, 'worktree_files_copied');
  }
  return {
    copied: copied.map(entry => entry.destination),
    warnings: problems.map(problem => copyWarning(problem, configuredFiles)),
  };
}

/** Link `worktree.linkFiles`, returning a warning for each entry that could not be linked. */
async function linkConfiguredFiles(
  canonicalRepoPath: string,
  worktreePath: string,
  configuredFiles: string[]
): Promise<string[]> {
  const linkFiles = [...new Set(configuredFiles)];
  if (linkFiles.length === 0) return [];
  const problems = await linkWorktreeFiles(canonicalRepoPath, worktreePath, linkFiles);
  return problems.map(problem => linkWarning(problem, configuredFiles));
}

/**
 * Initialize git submodules in a worktree when the repo uses them.
 *
 * ENOENT on `.gitmodules` → skip (zero-cost for non-submodule repos).
 * Any other error (EACCES, EIO, git failure, timeout) → throw. Silent
 * success on a half-initialized worktree is the exact class of bug this
 * function exists to prevent; an unreadable `.gitmodules` is materially
 * the same as a failed git op. The thrown error is classified by
 * `classifyIsolationError` into an actionable message.
 */
async function initSubmodules(worktreePath: string, env?: NodeJS.ProcessEnv): Promise<void> {
  try {
    await access(join(worktreePath, '.gitmodules'));
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      return;
    }
    getLog().error({ err, worktreePath }, 'worktree.submodule_check_failed');
    throw new IsolationFailure(
      'submodule_failed',
      `Submodule initialization failed: cannot read .gitmodules (${err.code ?? 'unknown error'})`,
      err
    );
  }

  try {
    await execFileAsync(
      'git',
      ['-C', worktreePath, 'submodule', 'update', '--init', '--recursive'],
      { timeout: 120000, env }
    );
    getLog().info({ worktreePath }, 'worktree.submodule_init_completed');
  } catch (error) {
    const err = error as Error & { stderr?: string };
    getLog().error({ err, worktreePath }, 'worktree.submodule_init_failed');
    const detail = err.stderr?.trim() || err.message;
    throw new IsolationFailure(
      'submodule_failed',
      `Submodule initialization failed: ${detail}`,
      err
    );
  }
}
