import { resolveSavedCheckout } from '@archon/core/services/registration-remote';
import { registeredAfterFailure } from '@archon/core/handlers/clone';
import { installRemoteAliases } from '@archon/core/services/remote-aliases';
import type { Codebase } from '@archon/core';
import * as codebaseDb from '@archon/core/db/codebases';
import { getProjectSourcePath } from '@archon/paths';
import { getLog } from './log';

/**
 * Get or create codebase for repository
 * Returns: codebase record, path to use, and whether it's new
 * Always uses canonical path (not worktree paths) for codebase registration
 */
export async function getOrCreateCodebaseForRepo(
  webUrl: string,
  owner: string,
  repo: string
): Promise<{
  codebase: Codebase;
  repoPath: string;
  isNew: boolean;
}> {
  // Try both with and without .git suffix to match existing clones
  const repoUrlNoGit = `${webUrl}/${owner}/${repo}`;
  const repoUrlWithGit = `${repoUrlNoGit}.git`;

  const findRegistered = async (): Promise<Codebase | null> =>
    (await codebaseDb.findCodebaseByRepoUrl(repoUrlNoGit)) ??
    (await codebaseDb.findCodebaseByRepoUrl(repoUrlWithGit));
  let existing = await findRegistered();

  // Canonical path uses the project source/ subdirectory so that worktrees/,
  // artifacts/, and logs/ live as siblings of the cloned repo (not nested
  // inside it). Mirrors the CLI /clone path; see issue #1547.
  const canonicalPath = getProjectSourcePath(owner, repo);

  if (!existing) {
    try {
      const codebase = await codebaseDb.createManagedCodebase({
        name: `${owner}/${repo}`,
        repository_url: repoUrlNoGit, // Store without .git for consistency
        default_cwd: canonicalPath,
      });

      getLog().info(
        { codebaseName: codebase.name, path: codebase.default_cwd },
        'github.codebase_created'
      );
      return { codebase, repoPath: codebase.default_cwd, isNew: true };
    } catch (error) {
      existing = await registeredAfterFailure(error, findRegistered, canonicalPath);
    }
  }

  const checkout = await resolveSavedCheckout(
    existing,
    repoUrlNoGit,
    await installRemoteAliases(repoUrlNoGit)
  );
  if (checkout !== existing.default_cwd) {
    await codebaseDb.updateCodebase(existing, { default_cwd: checkout });
    existing.default_cwd = checkout;
    getLog().info(
      { codebaseName: existing.name, canonicalPath: checkout },
      'github.stale_worktree_path_fixed'
    );
  }

  getLog().info(
    { codebaseName: existing.name, path: existing.default_cwd },
    'github.existing_codebase_found'
  );
  return { codebase: existing, repoPath: existing.default_cwd, isNew: false };
}
