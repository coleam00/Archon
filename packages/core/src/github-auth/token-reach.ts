import type { GitHubAppSettings } from '../config/config-types';
import type { GitHubRepositoryRef, TokenReach } from './types';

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

/**
 * Whether a project's tokens may reach `requested`: its own repository, a repository its
 * reach lists, or any repository of an owner its reach names as `owner/*`.
 */
export function reachAllows(
  project: GitHubRepositoryRef,
  reach: TokenReach,
  requested: GitHubRepositoryRef
): boolean {
  const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
  if (same(project.owner, requested.owner) && same(project.repo, requested.repo)) return true;
  return reach.some(entry =>
    entry.kind === 'owner'
      ? same(entry.owner, requested.owner)
      : same(entry.owner, requested.owner) && same(entry.repo, requested.repo)
  );
}
