import type { GitHubAppSettings } from '../config/config-types';
import type { TokenReach } from './types';

/**
 * The {@link TokenReach} that `githubApp.tokenRepositories` gives the project `owner/repo`:
 * the repositories its entry lists, `installation`, or nothing beyond its own repository
 * when it has no entry. GitHub names are case-insensitive, so the lookup is too.
 */
export function tokenReachFor(
  settings: GitHubAppSettings | undefined,
  owner: string,
  repo: string
): TokenReach {
  const project = `${owner}/${repo}`.toLowerCase();
  const entry = Object.entries(settings?.tokenRepositories ?? {}).find(
    ([key]) => key.toLowerCase() === project
  )?.[1];
  if (entry === undefined) return [];
  if (entry === 'installation') return entry;
  return entry.map(listed => {
    const [listedOwner = '', listedRepo = ''] = listed.split('/');
    return { owner: listedOwner, repo: listedRepo };
  });
}
