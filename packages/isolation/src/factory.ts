/**
 * Isolation Provider Factory
 *
 * Centralized factory for isolation providers with config injection.
 * Currently only supports WorktreeProvider (git worktrees).
 */

import type {
  IIsolationProvider,
  IsolationRequest,
  RepoConfigLoader,
  WorktreeSetupExecutor,
} from './types';
import { WorktreeProvider } from './providers/worktree';
import { checkWorktreeStart } from './providers/worktree/create';
import {
  setUpWorktreeCopy as setUpCopy,
  type WorktreeSetupTarget,
} from './providers/worktree/setup';

let configuredExecutor: WorktreeSetupExecutor | undefined;
let provider: IIsolationProvider | null = null;
let configuredLoader: RepoConfigLoader = () => Promise.resolve(null);

/**
 * Configure the isolation system with a repo config loader.
 * Must be called before getIsolationProvider() for full functionality.
 * If not called, WorktreeProvider uses a no-op loader (no custom baseBranch, copyFiles, linkFiles, or path).
 */
export function configureIsolation(
  loader: RepoConfigLoader,
  setupExecutor?: WorktreeSetupExecutor
): void {
  configuredLoader = loader;
  configuredExecutor = setupExecutor;
  provider = null; // Reset singleton so it picks up new loader
}

/**
 * Get the isolation provider instance (singleton).
 * Currently only returns WorktreeProvider.
 */
export function getIsolationProvider(): IIsolationProvider {
  provider ??= new WorktreeProvider(configuredLoader, configuredExecutor);
  return provider;
}

/**
 * Refuse a worktree start that is already known to fail: an ambiguous remote, or, with
 * no remote, a base branch that is missing or has no commit, or a start point that
 * names no commit. These are the checks `create()` runs first, read through the
 * configured loader, so a caller can refuse before taking a slot.
 */
export async function checkWorktreeStartable(request: IsolationRequest): Promise<void> {
  const repoPath = request.canonicalRepoPath;
  await checkWorktreeStart(repoPath, await configuredLoader(repoPath), request);
}

/**
 * Run the project's worktree setup in a throwaway copy of a run's checkout, with the
 * `worktree` block the configured loader reads at `configRoot`. Returns a warning for each
 * configured file the copy goes without; throws when the setup failed.
 */
export async function setUpWorktreeCopy(
  target: WorktreeSetupTarget & { configRoot: string },
  setupExecutor: WorktreeSetupExecutor
): Promise<string[]> {
  return setUpCopy(target, configuredLoader, setupExecutor);
}
