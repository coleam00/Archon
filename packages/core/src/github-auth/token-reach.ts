import type { GitHubAppSettings } from '../config/config-types';
import type { GitHubRepositoryRef, TokenProject, TokenReach } from './types';

/** A project's key in `githubApp.tokenRepositories`: `owner/repo` or `_folder/<slug>`. */
export function tokenProjectKey(project: TokenProject): string {
  return project.kind === 'folder' ? `_folder/${project.slug}` : `${project.owner}/${project.repo}`;
}

/**
 * The {@link TokenReach} that `githubApp.tokenRepositories` gives a project by its key: the
 * entries it lists, or none when it has no entry. GitHub names are case-insensitive, so the
 * lookup is too.
 */
export function tokenReachFor(
  settings: GitHubAppSettings | undefined,
  projectKey: string
): TokenReach {
  const project = projectKey.toLowerCase();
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
 * Whether a project's tokens may reach `requested`: a repository project's own repository,
 * a repository its reach lists, or any repository of an owner its reach names as `owner/*`.
 */
export function reachAllows(
  project: TokenProject,
  reach: TokenReach,
  requested: GitHubRepositoryRef
): boolean {
  const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
  if (
    project.kind === 'repository' &&
    same(project.owner, requested.owner) &&
    same(project.repo, requested.repo)
  )
    return true;
  return reach.some(entry =>
    entry.kind === 'owner'
      ? same(entry.owner, requested.owner)
      : same(entry.owner, requested.owner) && same(entry.repo, requested.repo)
  );
}
