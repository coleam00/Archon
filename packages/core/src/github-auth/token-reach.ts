import type { GitHubAppSettings } from '../config/config-types';
import type { TokenReach } from './types';

/**
 * The {@link TokenReach} that `githubApp.tokenRepositories` gives the project `owner/repo`:
 * the entries it lists, or nothing beyond its own repository when it has no entry. GitHub
 * names are case-insensitive, so the lookup is too.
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
  return (entry ?? []).map(listed => {
    // The schema admits only `owner/repo` and `owner/*`.
    const [listedOwner = '', listedRepo = ''] = listed.split('/');
    return listedRepo === '*'
      ? { kind: 'owner', owner: listedOwner }
      : { kind: 'repository', owner: listedOwner, repo: listedRepo };
  });
}
