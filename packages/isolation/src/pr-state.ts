/**
 * PR state lookup via the `gh` CLI.
 *
 * Remotes on neither github.com nor the GitHub Enterprise Server `GITHUB_URL`
 * names return 'NONE'. A remote on one of them that `gh` cannot be asked about
 * (no `owner/repo` path, another scheme or port, a server on http or a
 * non-default port) and failed inspection, including a missing `gh` CLI or no `gh` login
 * for that host, return 'UNAVAILABLE', which callers must not read as "no PR".
 */
import { execFileAsync, GITHUB_COM_HOST, readGitHubHost } from '@archon/git';
import type { BranchName, RepoPath } from '@archon/git';
import { createLogger } from '@archon/paths';
import { parseGitRemote } from '@archon/paths/git-remote';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('isolation');
  return cachedLog;
}

export type PrState = 'MERGED' | 'CLOSED' | 'OPEN' | 'NONE';

/**
 * A PR found for a branch carries the commit it was opened (and, if merged,
 * merged) at. The branch name alone is not an identity: run branch names are
 * derived from the run identifier and get reused, so a caller deciding anything
 * destructive must check the local branch against `headSha`.
 */
export type PrLookup =
  | { state: 'NONE' }
  | { state: 'UNAVAILABLE' }
  | { state: Exclude<PrState, 'NONE'>; headSha: string };

const NO_PR: PrLookup = { state: 'NONE' };
const UNAVAILABLE: PrLookup = { state: 'UNAVAILABLE' };

/**
 * Look up the PR for a branch in the GitHub remote: an open one when there is one, else the
 * most recent.
 *
 * Returns:
 *   - OPEN with the PR's head commit if an open PR exists with that head branch
 *   - else MERGED / CLOSED with the head commit of the most recent PR with that head branch
 *   - NONE if no PR exists or the remote is not GitHub
 *   - UNAVAILABLE if remote inspection or gh failed, or its output could not be read
 *
 * The optional `cache` map dedupes lookups within a single cleanup invocation.
 * The optional `remote` selects which git remote to inspect (default: 'origin').
 */
export async function getPrState(
  branch: BranchName,
  repoPath: RepoPath,
  cache?: Map<string, PrLookup>,
  remote = 'origin'
): Promise<PrLookup> {
  const cacheKey = `${repoPath}\u0000${remote}\u0000${branch}`;
  const cached = cache?.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  // Check whether the remote is on GitHub. Non-GitHub remotes are out of scope.
  let remoteUrl = '';
  try {
    const { stdout } = await execFileAsync('git', ['-C', repoPath, 'remote', 'get-url', remote], {
      timeout: 10000,
    });
    remoteUrl = stdout.trim();
  } catch (error) {
    getLog().warn(
      { repoPath, branch, stage: 'remote', code: errorCode(error) },
      'isolation.pr_state_remote_lookup_failed'
    );
    cache?.set(cacheKey, UNAVAILABLE);
    return UNAVAILABLE;
  }

  const target = githubRemote(remoteUrl);
  if (target.kind !== 'repo') {
    if (target.kind === 'none')
      getLog().debug({ repoPath, branch }, 'isolation.pr_state_github_only');
    else getLog().warn({ repoPath, branch }, 'isolation.pr_state_remote_unaskable');
    const lookup = target.kind === 'none' ? NO_PR : UNAVAILABLE;
    cache?.set(cacheKey, lookup);
    return lookup;
  }
  const { selector } = target;

  // An open PR is asked for on its own: the newest PR for a head name can be a closed one
  // that hides an older open PR, and an open PR is what keeps a checkout.
  let result = await queryBranchPr(selector, branch, 'open', repoPath);
  if (result.state === 'NONE') result = await queryBranchPr(selector, branch, 'all', repoPath);
  cache?.set(cacheKey, result);
  return result;
}

/** The newest PR with head `branch` in `state` on the repository `selector` names. */
async function queryBranchPr(
  selector: string,
  branch: BranchName,
  state: 'open' | 'all',
  repoPath: RepoPath
): Promise<PrLookup> {
  try {
    const { stdout } = await execFileAsync(
      'gh',
      [
        'pr',
        'list',
        '--repo',
        selector,
        '--head',
        branch,
        '--state',
        state,
        '--json',
        'state,headRefOid',
        '--limit',
        '1',
      ],
      { timeout: 15000, cwd: repoPath }
    );
    const parsed: unknown = JSON.parse(stdout);
    if (!Array.isArray(parsed)) throw new Error('Invalid branch PR response');
    const first: unknown = parsed[0];
    if (parsed.length === 0) return NO_PR;
    if (
      isRecord(first) &&
      (first.state === 'MERGED' || first.state === 'CLOSED' || first.state === 'OPEN') &&
      typeof first.headRefOid === 'string' &&
      first.headRefOid.length > 0
    ) {
      return { state: first.state, headSha: first.headRefOid };
    }
    getLog().warn({ branch, repoPath }, 'isolation.pr_state_unreadable');
    return UNAVAILABLE;
  } catch (error) {
    getLog().warn(
      { branch, repoPath, stage: 'query', code: errorCode(error) },
      'isolation.pr_state_lookup_failed'
    );
    return UNAVAILABLE;
  }
}

export type CommitPrLookup =
  | Extract<PrLookup, { state: 'NONE' | 'UNAVAILABLE' }>
  | { state: 'UNKNOWN_COMMIT' }
  | { state: 'FOUND'; prs: readonly Extract<PrLookup, { headSha: string }>[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorCode(error: unknown): string | number | undefined {
  const code = isRecord(error) ? error.code : undefined;
  return typeof code === 'string' || typeof code === 'number' ? code : undefined;
}

/**
 * Where `gh` can ask about a remote: `none` for a remote on no GitHub host,
 * `unaskable` for one on a GitHub host that `gh` cannot be pointed at safely,
 * else the `--hostname` and the `HOST/OWNER/REPO` selector to ask by.
 */
type GithubRemote =
  | { kind: 'none' }
  | { kind: 'unaskable' }
  | { kind: 'repo'; hostname: string; selector: string };

/**
 * A remote on github.com or on the GitHub Enterprise Server `GITHUB_URL` names.
 * An SSH remote matches by host name, since its port is not the web port; an
 * http(s) remote on that host name must also match the configured scheme and
 * port, or it may be another server. `gh` takes a bare host name and builds
 * https endpoints from it, so a server on http or a non-default port cannot be
 * asked.
 */
function githubRemote(remoteUrl: string): GithubRemote {
  const parsed = parseGitRemote(remoteUrl);
  if (parsed.kind !== 'git') return { kind: 'none' };
  const remote = parsed.remote;
  const web = [GITHUB_COM_HOST, readGitHubHost()]
    .map(github => (github ? new URL(github.webUrl) : null))
    .find(url => url?.hostname === remote.host);
  if (!web) return { kind: 'none' };
  // `gh` reaches a host over https on the default port only.
  if (web.protocol !== 'https:' || web.port !== '') return { kind: 'unaskable' };
  if (
    (remote.form === 'http' || remote.form === 'https') &&
    (`${remote.form}:` !== web.protocol || remote.endpoint !== web.host)
  ) {
    return { kind: 'unaskable' };
  }
  const repository = githubRepository(remote.segments);
  return repository
    ? { kind: 'repo', hostname: web.hostname, selector: `${web.hostname}/${repository}` }
    : { kind: 'unaskable' };
}

/** `owner/repo` from a GitHub remote's path, decoded, or null when it names no repository. */
function githubRepository(segments: readonly string[]): string | null {
  if (segments.length !== 2) return null;
  try {
    const names = segments.map(segment => decodeURIComponent(segment));
    return names.every(name => /^[\w.-]+$/.test(name) && name !== '.' && name !== '..')
      ? names.join('/')
      : null;
  } catch {
    return null;
  }
}

function parseCommitPr(pr: unknown, repository: string): Extract<PrLookup, { headSha: string }> {
  if (
    !isRecord(pr) ||
    (pr.state !== 'open' && pr.state !== 'closed') ||
    !(
      pr.merged_at === null ||
      (typeof pr.merged_at === 'string' && Number.isFinite(Date.parse(pr.merged_at)))
    ) ||
    (pr.state === 'open' && pr.merged_at !== null) ||
    !isRecord(pr.head) ||
    typeof pr.head.sha !== 'string' ||
    !/^[a-f0-9]{40}$/i.test(pr.head.sha) ||
    !isRecord(pr.base) ||
    !isRecord(pr.base.repo) ||
    typeof pr.base.repo.full_name !== 'string' ||
    pr.base.repo.full_name.toLowerCase() !== repository.toLowerCase()
  ) {
    throw new Error('Invalid commit-associated PR');
  }
  return {
    state: pr.merged_at !== null ? 'MERGED' : pr.state === 'closed' ? 'CLOSED' : 'OPEN',
    headSha: pr.head.sha,
  };
}

function parseCommitPrs(
  stdout: string,
  repository: string
): Extract<CommitPrLookup, { state: 'NONE' | 'FOUND' }> {
  const prs = stdout
    .trim()
    .split('\n')
    .flatMap(line => {
      const page: unknown = JSON.parse(line);
      if (!Array.isArray(page)) throw new Error('Invalid PR page');
      return page.map((pr: unknown) => parseCommitPr(pr, repository));
    });
  return prs.length ? { state: 'FOUND', prs } : { state: 'NONE' };
}

function isCommitAssociationRejected(error: unknown): boolean {
  if (!isRecord(error) || error.code !== 1 || typeof error.stdout !== 'string') return false;
  try {
    const response: unknown = JSON.parse(error.stdout);
    return isRecord(response) && response.status === '422';
  } catch {
    return false;
  }
}

async function commitExistsOnGithub(
  hostname: string,
  sha: string,
  repository: string,
  repoPath: RepoPath
): Promise<boolean> {
  const [owner, name] = repository.split('/');
  const { stdout } = await execFileAsync(
    'gh',
    [
      'api',
      '--hostname',
      hostname,
      'graphql',
      '-f',
      'query=query($owner:String!,$name:String!,$oid:GitObjectID!){repository(owner:$owner,name:$name){object(oid:$oid){__typename oid}}}',
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
      '-f',
      `oid=${sha}`,
    ],
    { timeout: 15000, cwd: repoPath }
  );
  const response: unknown = JSON.parse(stdout);
  if (
    !isRecord(response) ||
    ('errors' in response && !(Array.isArray(response.errors) && response.errors.length === 0)) ||
    !isRecord(response.data) ||
    !isRecord(response.data.repository)
  )
    throw new Error('Invalid commit inspection response');
  const object = response.data.repository.object;
  // Only an error-free null object in an accessible repository proves absence.
  if (object === null) return false;
  if (!isRecord(object) || object.__typename !== 'Commit' || object.oid !== sha)
    throw new Error('Invalid commit object');
  return true;
}

/** Associations are candidates only; callers must prove local tips against a candidate head. */
export async function getPrsForCommit(
  sha: string,
  repoPath: RepoPath,
  remote = 'origin'
): Promise<CommitPrLookup> {
  let stage: 'remote' | 'repository' | 'commit' | 'pulls' = 'remote';
  try {
    const { stdout: remoteOutput } = await execFileAsync(
      'git',
      ['-C', repoPath, 'remote', 'get-url', remote],
      { timeout: 10000 }
    );
    const target = githubRemote(remoteOutput.trim());
    if (target.kind === 'none') return { state: 'NONE' };
    if (target.kind === 'unaskable') throw new Error('GitHub remote cannot be asked');
    const { hostname, selector } = target;
    stage = 'repository';
    const { stdout: repositoryOutput } = await execFileAsync(
      'gh',
      ['repo', 'view', selector, '--json', 'nameWithOwner'],
      { timeout: 15000, cwd: repoPath }
    );
    const repository: unknown = JSON.parse(repositoryOutput);
    if (
      !isRecord(repository) ||
      typeof repository.nameWithOwner !== 'string' ||
      !/^[\w.-]+\/[\w.-]+$/.test(repository.nameWithOwner)
    ) {
      throw new Error('Invalid repository identity');
    }
    stage = 'pulls';
    let result: ReturnType<typeof parseCommitPrs> | { state: 'UNAVAILABLE'; error: unknown };
    try {
      const { stdout } = await execFileAsync(
        'gh',
        [
          'api',
          '--hostname',
          hostname,
          `repos/${repository.nameWithOwner}/commits/${sha}/pulls?per_page=100`,
          '--paginate',
          '--jq',
          'map({state, merged_at, head: {sha: .head.sha}, base: {repo: {full_name: .base.repo.full_name}}})',
        ],
        { timeout: 15000, cwd: repoPath }
      );
      result = parseCommitPrs(stdout, repository.nameWithOwner);
    } catch (error) {
      result = { state: 'UNAVAILABLE', error };
    }
    if (result.state === 'FOUND') return result;
    stage = 'commit';
    const commitExists = await commitExistsOnGithub(
      hostname,
      sha,
      repository.nameWithOwner,
      repoPath
    );
    if (result.state === 'UNAVAILABLE') {
      // GitHub rejects missing SHAs with 422; only the object query proves absence.
      if (!commitExists && isCommitAssociationRejected(result.error))
        return { state: 'UNKNOWN_COMMIT' };
      stage = 'pulls';
      throw result.error;
    }
    return commitExists ? result : { state: 'UNKNOWN_COMMIT' };
  } catch (error) {
    const code = errorCode(error);
    // Exec errors can embed remote credentials and response bodies; log only the stage and code.
    getLog().warn(
      {
        repoPath,
        stage,
        code,
      },
      'isolation.commit_pr_lookup_failed'
    );
    return { state: 'UNAVAILABLE' };
  }
}
