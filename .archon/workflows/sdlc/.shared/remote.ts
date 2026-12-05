/**
 * Which git remote holds a repository, decided from each remote's URL, never its name.
 *
 * A checkout can be a fork (`origin`) beside the canonical repository (`upstream`), or
 * name its remotes anything at all. Every script that fetches a base or pushes a head
 * is handed the repository identity an agent resolved (`{host, path}`) and finds the
 * remote here, so no script assumes `origin`. The forge owns repository identity;
 * this module removes URL userinfo before asking it, and asks only for the remotes a
 * caller needs: the chosen remote for the workflow's repository, every configured URL
 * when a remote is looked up by repository. The configured URL is read, before any
 * `url.<base>.insteadOf` rewrite: that is the repository the operator named.
 */

import { randomUUID } from 'node:crypto';
import { forge, input } from 'archon:script';
import { type QualifiedPr, sameRepo } from './identity.ts';
import { git, gitOrThrow } from './git.ts';

type Repo = QualifiedPr['repo'];

/** Every configured remote's name and URL, userinfo removed, in the order git lists them. */
function remotes(
  checkout = process.cwd()
): { readonly name: string; readonly url: string }[] {
  const listed = git('-C', checkout, 'config', '--get-regexp', '^remote\\..*\\.url$');
  // Exit 1 means no remote is configured at all; anything else non-zero is a failure.
  if (listed.code !== 0 && listed.code !== 1) {
    throw new Error(`git config --get-regexp failed: ${listed.stderr}`);
  }
  return listed.stdout.split('\n').flatMap(line => {
    const space = line.indexOf(' ');
    if (space === -1) return [];
    const url = line.slice(space + 1).trim().replace(/^([a-z][a-z\d+.-]*:\/\/)[^/\\?#]*@/i, '$1');
    return [{ name: line.slice('remote.'.length, space - '.url'.length), url }];
  });
}

/** The repository the forge resolves a remote URL to, or undefined when it resolves none. */
function resolve(url: string): Repo | undefined {
  const value = forge('resolve', { remote: url });
  return value.kind === 'resolved' ? value.repo : undefined;
}

/**
 * The repository a workflow works on: its `repo_host` and `repo_path` inputs when both
 * are set, otherwise the repository the forge's `resolve` finds for this checkout's
 * remote. That remote is the only one, or `origin` among several, the remote git
 * clones and Archon registers by default. A checkout whose `origin` is a fork works on
 * the fork, so a run there passes both inputs; a binding always does.
 */
export function workflowRepo(): Repo {
  const host = input('repo_host').trim();
  const path = input('repo_path').trim();
  if (host !== '' && path !== '') return { host, path };
  if (host !== '' || path !== '') throw new Error('set both repo_host and repo_path, or neither');
  // A remote with several `url` entries is listed once per URL; git fetches from the first.
  const all = remotes();
  const names = [...new Set(all.map(candidate => candidate.name))];
  const chosen = names.length === 1 ? names[0] : names.find(name => name === 'origin');
  const remote = all.find(candidate => candidate.name === chosen);
  if (remote === undefined) {
    throw new Error(
      all.length === 0
        ? 'repo_host and repo_path are empty, and this checkout has no git remote'
        : `repo_host and repo_path are empty, and this checkout has several git remotes and none is origin (${names.join(', ')}); set both inputs`
    );
  }
  // Only the chosen remote is resolved: another remote's plugin failure is not this run's.
  const repo = resolve(remote.url);
  if (repo === undefined) {
    throw new Error(
      `repo_host and repo_path are empty, and git remote ${remote.name} does not resolve to a repository through an installed forge plugin`
    );
  }
  return repo;
}

/** The one remote whose URL names `repo`, undefined when none does; refuses on several. */
export function findRemote(repo: Repo, checkout = process.cwd()): string | undefined {
  const names = new Set<string>();
  for (const remote of remotes(checkout)) {
    const resolved = resolve(remote.url);
    if (resolved && sameRepo(resolved, repo)) names.add(remote.name);
  }
  if (names.size > 1) {
    throw new Error(
      `several git remotes point at ${repo.host}/${repo.path} (${[...names].join(', ')}); ` +
        'which one is canonical is ambiguous'
    );
  }
  return [...names][0];
}

/** The one remote whose URL names `repo`; refuses on none or several. */
export function remoteFor(repo: Repo, checkout = process.cwd()): string {
  const remote = findRemote(repo, checkout);
  if (remote === undefined) throw new Error(`no git remote points at ${repo.host}/${repo.path}`);
  return remote;
}

/**
 * Fetch into a unique ref: tracking refs are shared by worktrees, and FETCH_HEAD
 * can be overwritten by another fetch in this checkout.
 */
export function fetchDefaultBranch(repo: Repo): { readonly branch: string; readonly sha: string } {
  const remote = remoteFor(repo);
  const ref = `refs/archon/fetch/${randomUUID()}`;
  try {
    gitOrThrow('fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--refmap=', remote, `HEAD:${ref}`);
    const sha = gitOrThrow('rev-parse', '--verify', ref);
    const head = gitOrThrow('ls-remote', '--symref', remote, 'HEAD');
    const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(head)?.[1];
    if (branch === undefined) throw new Error(`${remote} reports no default branch`);
    if (!head.split('\n').includes(`${sha}\tHEAD`)) {
      throw new Error(`${remote} default branch changed during fetch; cannot verify the fetched snapshot`);
    }
    return { branch, sha };
  } finally {
    gitOrThrow('update-ref', '-d', ref);
  }
}

/**
 * The run's base branch as the engine resolved it (`$BASE_BRANCH`): the item's landing
 * branch when it has one, else the repository's base. The build checkout and the merge
 * gate both judge against it, so a pull request is built and merged on the same branch.
 */
export function runBase(): string {
  const base = process.env.BASE_BRANCH;
  if (!base) throw new Error('the run has no base branch ($BASE_BRANCH)');
  return base;
}

/** The commit `branch` is at on the remote that names `repo`, fetched into a unique ref as above. */
export function fetchBranch(repo: Repo, branch: string): string {
  const remote = remoteFor(repo);
  const ref = `refs/archon/fetch/${randomUUID()}`;
  try {
    gitOrThrow('fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--refmap=', remote, `refs/heads/${branch}:${ref}`);
    return gitOrThrow('rev-parse', '--verify', ref);
  } finally {
    gitOrThrow('update-ref', '-d', ref);
  }
}
