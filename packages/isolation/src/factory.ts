/**
 * Isolation Provider Factory
 *
 * Centralized factory for isolation providers with config injection.
 * Currently only supports WorktreeProvider (git worktrees).
 */

import type { IIsolationProvider, RepoConfigLoader, WorktreeSetupExecutor } from './types';
import { WorktreeProvider } from './providers/worktree';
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
