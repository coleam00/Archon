import { getProjectStoragePaths, resolveProjectStorageKey } from '@archon/paths';
import {
  CanonicalRepoPathUnavailableError,
  getCanonicalRepoPath,
  getWorktreeBase,
  toRepoPath,
} from '@archon/git';
import { resolveRepoLocalOverride } from '@archon/isolation';
import { isAbsolute, resolve } from 'node:path';
import { loadRepoConfig } from '../config/config-loader';
import type { Codebase } from '../schemas/codebase';

type ProjectLocationIdentity = Pick<Codebase, 'name' | 'kind' | 'default_cwd' | 'storage_key'>;

export async function getProjectLocations(project: ProjectLocationIdentity): Promise<string[]> {
  const storageRoot = getProjectStoragePaths(
    resolveProjectStorageKey(project, project.default_cwd)
  ).root;
  if (project.kind === 'folder') return [storageRoot];
  let primaryPath;
  try {
    primaryPath = await getCanonicalRepoPath(project.default_cwd);
  } catch (error) {
    // Separate Git directories have no reverse pointer to their primary checkout.
    if (!(error instanceof CanonicalRepoPathUnavailableError)) throw error;
    primaryPath = toRepoPath(project.default_cwd);
  }
  const worktreeBase = async (path: string): Promise<string> => {
    const config = await loadRepoConfig(path);
    const repoLocal = resolveRepoLocalOverride(config.worktree?.path, path);
    return resolve(getWorktreeBase(toRepoPath(path), project, { repoLocal }).base);
  };
  const registeredBase = await worktreeBase(project.default_cwd);
  const primaryBase =
    primaryPath === project.default_cwd ? registeredBase : await worktreeBase(primaryPath);
  return [storageRoot, registeredBase, primaryBase];
}

/**
 * The first managed location (storage root, then worktree bases) that registering `current` at
 * `defaultCwd` would move, or null when every location stays. A project with a storage identity
 * moves none but a repo-local worktree directory, which sits inside the checkout. A `current`
 * whose stored path is not absolute names no checkout, so no location of it is known that could
 * move; resolving it would read git and config in this process's directory.
 */
export async function projectLocationMove(
  current: ProjectLocationIdentity,
  defaultCwd: string
): Promise<{ from: string; to: string } | null> {
  if (!isAbsolute(current.default_cwd)) return null;
  const from = await getProjectLocations(current);
  const to = await getProjectLocations({ ...current, default_cwd: defaultCwd });
  const moved = from.findIndex((path, i) => path !== to[i]);
  return moved === -1 ? null : { from: from[moved], to: to[moved] };
}
