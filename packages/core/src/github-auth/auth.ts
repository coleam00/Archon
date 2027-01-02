/**
 * GitHub App auth provider factory.
 *
 * Two caches:
 *   1. lookupCache:  `owner/repo → installationId` (1h TTL; evicted on 401 via
 *      evictRepo so an App reinstall, which assigns a NEW installation id,
 *      doesn't lock us into the stale id for the full hour). An expired entry
 *      still serves as fallback when the re-lookup fails with a 5xx or network
 *      error.
 *   2. tokenCache:   `installationId → repository set → CachedInstallationToken`
 *      (1h GitHub TTL, we refresh 5min before expiry on access). Used for run
 *      tokens, clone credentials, the git credential source and the adapter's
 *      API calls. Keyed by installation first so a 401 evicts every set at once.
 *
 * No background timers: refresh-on-access only. The cache lookup itself
 * decides whether to issue a new token; no setInterval, no leaked handles,
 * survives process suspend/resume cleanly.
 *
 * 401 handling is `onFreshToken`'s: the one place a call runs on an installation token and
 * its 401 is seen, behind `withApiToken` and `withRepositoryToken`. Everyone else gets a
 * token string and no retry.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { githubRefusal, githubSend, GitHubError } from './github-client';
import { createLogger } from '@archon/paths';
import { registerSecret } from '@archon/paths/credential-redaction';
import { z } from 'zod';
import { APP_JWT_BACKDATE_SECONDS, signAppJwt } from './app-jwt';
import type {
  GitHubAppConfig,
  IGitHubAppAuthProvider,
  CachedInstallationToken,
  GitHubRepositoryRef,
  TokenProject,
  TokenReachResolver,
} from './types';
import { AppNotInstalledError, AppPrivateKeyError, OutsideTokenReachError } from './errors';
import { reachAllows, tokenProjectKey } from './token-reach';

/** Refresh the cached token if it will expire within this window (ms). */
const REFRESH_BUFFER_MS = 5 * 60 * 1000;

/** The token cache's key for a token covering the whole installation. */
const INSTALLATION_SCOPE = '*';

/** owner/repo → installationId TTL. App install/uninstall is rare; 1h is plenty. */
const LOOKUP_CACHE_TTL_MS = 60 * 60 * 1000;

/** Waits before each retry of a transient GitHub failure; its length is the retry count. */
const TRANSIENT_RETRY_DELAYS_MS = [200, 800];

/**
 * GitHub can answer 401 to a new installation token until it has spread to every server. A call on
 * a token younger than this waits 1s, 2s, then 3s and tries again, before the 401 is believed.
 */
const TOKEN_SPREAD_MS = 5_000;
const TOKEN_SPREAD_RETRIES = 3;

const installationSchema = z.object({ id: z.number() });
const accessTokenSchema = z.object({ token: z.string().min(1), expires_at: z.string() });

function isUnauthorized(err: unknown): boolean {
  return err instanceof GitHubError && err.status === 401;
}

/** How far this machine's clock is behind the server that answered; 0 when it does not say. */
function clockSkewSeconds(response: Response): number {
  const server = Date.parse(response.headers.get('date') ?? '');
  return Number.isNaN(server) ? 0 : Math.round((server - Date.now()) / 1000);
}

/**
 * A GitHub 5xx or a failure with no HTTP status (network error) can clear on
 * its own. 4xx cannot: 404 means the App is not installed and 401 means the
 * credential is dead, so those must surface instead of being retried or
 * papered over with cached state.
 */
function isTransientGitHubError(err: unknown): boolean {
  const status = (err as { status?: number }).status;
  return status === undefined || status >= 500;
}

async function withTransientRetry<T>(fn: () => Promise<T>, sleep: Sleep): Promise<T> {
  for (const delayMs of TRANSIENT_RETRY_DELAYS_MS) {
    try {
      return await fn();
    } catch (err) {
      if (!isTransientGitHubError(err)) throw err;
      getLog().warn(
        { err, status: (err as { status?: number }).status, delayMs },
        'github_auth.request_retrying'
      );
      await sleep(delayMs);
    }
  }
  return fn();
}

/** Waits before a retry; tests replace it so they do not wait. */
type Sleep = (ms: number) => Promise<unknown>;

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('github-auth');
  return cachedLog;
}

interface RepoLookup {
  installationId: number;
  cachedAt: number;
}

function lookupKey(owner: string, repo: string): string {
  return `${owner.toLowerCase()}/${repo.toLowerCase()}`;
}

export function createGitHubAppAuthProvider(
  config: GitHubAppConfig,
  tokenReach: TokenReachResolver,
  sleep: Sleep = Bun.sleep
): IGitHubAppAuthProvider {
  if (!config.appId.trim()) {
    throw new AppPrivateKeyError(
      'createGitHubAppAuthProvider: appId is empty. Set GITHUB_APP_ID to the numeric App ID.'
    );
  }
  if (!config.slug.trim()) {
    throw new AppPrivateKeyError(
      'createGitHubAppAuthProvider: slug is empty. Set GITHUB_APP_SLUG to the App slug.'
    );
  }

  /**
   * One call as the App itself, for installation lookups and token requests. When GitHub refuses
   * the assertion and its own clock says ours is wrong, the call is signed once more for its time.
   */
  async function appRequest(path: string, init?: RequestInit): Promise<unknown> {
    const send = (skewSeconds?: number): Promise<Response> =>
      githubSend(fetch, signAppJwt(config, skewSeconds), `${config.apiBaseUrl}${path}`, init);
    let response = await send();
    const skewSeconds = response.status === 401 ? clockSkewSeconds(response) : 0;
    if (Math.abs(skewSeconds) > APP_JWT_BACKDATE_SECONDS) {
      getLog().warn({ skewSeconds }, 'github_auth.clock_skew_corrected');
      tellOperator(`This machine's clock is off from GitHub's by ${String(skewSeconds)} seconds.`);
      response = await send(skewSeconds);
    }
    if (!response.ok) throw await githubRefusal(response);
    return response.json();
  }

  const tokenCache = new Map<number, Map<string, CachedInstallationToken>>();
  const lookupCache = new Map<string, RepoLookup>();

  async function lookupInstallationId(owner: string, repo: string): Promise<number> {
    const key = lookupKey(owner, repo);
    const cached = lookupCache.get(key);
    if (cached && Date.now() - cached.cachedAt < LOOKUP_CACHE_TTL_MS) {
      return cached.installationId;
    }
    getLog().debug({ owner, repo }, 'github_auth.install_lookup_started');
    const lookup = (): Promise<unknown> =>
      appRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/installation`);
    try {
      // With an expired entry in hand, a failed lookup falls back to it below,
      // so retrying would only delay every caller for the length of an outage.
      const answer = cached ? await lookup() : await withTransientRetry(lookup, sleep);
      const installationId = installationSchema.parse(answer).id;
      lookupCache.set(key, { installationId, cachedAt: Date.now() });
      getLog().info({ owner, repo, installationId }, 'github_auth.install_lookup_completed');
      return installationId;
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 404) {
        getLog().warn({ owner, repo }, 'github_auth.install_lookup_not_installed');
        throw new AppNotInstalledError(owner, repo, config.slug);
      }
      // GitHub's installation-lookup endpoints can fail with 5xx for minutes
      // while token issuance keeps working. An installation id only changes
      // on uninstall/reinstall, which surfaces as 404/401 and evicts the
      // entry, so an expired id stays the best answer during a transient
      // outage. The entry keeps its old cachedAt, so every call still
      // re-tries the lookup and recovers as soon as GitHub does.
      if (cached && isTransientGitHubError(err)) {
        getLog().warn(
          { err, owner, repo, status, installationId: cached.installationId },
          'github_auth.install_lookup_stale_fallback'
        );
        return cached.installationId;
      }
      getLog().error({ err, owner, repo }, 'github_auth.install_lookup_failed');
      throw err;
    }
  }

  async function resolveInstallationId(owner: string, repo: string): Promise<number> {
    return config.defaultInstallationId ?? lookupInstallationId(owner, repo);
  }

  /**
   * Mint (or serve from cache) a token for `installationId`, limited to `repositories` by
   * name, or covering the whole installation when they are absent. GitHub refuses a
   * request for a repository outside the installation instead of narrowing it.
   */
  async function mintInstallationToken(
    installationId: number,
    repositories: readonly string[] | undefined
  ): Promise<CachedInstallationToken> {
    const scopeKey = repositories ? repositories.join(',') : INSTALLATION_SCOPE;
    let byScope = tokenCache.get(installationId);
    const cached = byScope?.get(scopeKey);
    if (cached && Date.now() + REFRESH_BUFFER_MS < cached.expiresAtMs) {
      return cached;
    }
    getLog().debug({ installationId, repositories }, 'github_auth.token_resolve_started');
    try {
      const answer = await withTransientRetry(
        () =>
          appRequest(`/app/installations/${String(installationId)}/access_tokens`, {
            method: 'POST',
            ...(repositories ? { body: JSON.stringify({ repositories }) } : {}),
          }),
        sleep
      );
      const { token, expires_at: expiresAt } = accessTokenSchema.parse(answer);
      registerSecret(token);
      const expiresAtMs = new Date(expiresAt).getTime();
      const minted = { token, mintedAtMs: Date.now(), expiresAtMs };
      if (!byScope) {
        byScope = new Map();
        tokenCache.set(installationId, byScope);
      }
      byScope.set(scopeKey, minted);
      getLog().info(
        { installationId, repositories, expiresAtMs },
        'github_auth.token_resolve_completed'
      );
      return minted;
    } catch (err) {
      // Surface the installationId in logs — without this the upstream
      // handler only sees GitHub's 401 with no link back to which
      // installation died.
      getLog().error(
        { err, installationId, repositories, status: (err as { status?: number }).status },
        'github_auth.token_resolve_failed'
      );
      throw err;
    }
  }

  async function projectToken(
    project: TokenProject,
    requested: GitHubRepositoryRef
  ): Promise<CachedInstallationToken> {
    const reach = await tokenReach(tokenProjectKey(project));
    if (!reachAllows(project, reach, requested))
      throw new OutsideTokenReachError(
        tokenProjectKey(project),
        `${requested.owner}/${requested.repo}`
      );
    const installationId = await lookupInstallationId(requested.owner, requested.repo);
    // An App has one installation per account, so `owner/*` for the requested repository's
    // owner is that whole installation.
    const owner = requested.owner.toLowerCase();
    if (reach.some(entry => entry.kind === 'owner' && entry.owner.toLowerCase() === owner))
      return mintInstallationToken(installationId, undefined);
    // The token request names repositories without an owner, which the installation's
    // account supplies. A repository of the project in another installation has its own token.
    const names = new Map([[requested.repo.toLowerCase(), requested.repo]]);
    const own =
      project.kind === 'repository' &&
      !(
        project.owner.toLowerCase() === owner &&
        project.repo.toLowerCase() === requested.repo.toLowerCase()
      )
        ? [project]
        : [];
    for (const other of [...own, ...reach]) {
      if (other.kind !== 'repository') continue;
      if ((await lookupInstallationId(other.owner, other.repo)) === installationId)
        names.set(other.repo.toLowerCase(), other.repo);
    }
    return mintInstallationToken(
      installationId,
      [...names.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, name]) => name)
    );
  }

  async function getProjectToken(
    project: TokenProject,
    requested: GitHubRepositoryRef
  ): Promise<string> {
    return (await projectToken(project, requested)).token;
  }

  /** The repository's token as its own project. */
  function repositoryToken(owner: string, repo: string): Promise<CachedInstallationToken> {
    return projectToken({ kind: 'repository', owner, repo }, { owner, repo });
  }

  async function getInstallationToken(owner: string, repo: string): Promise<string> {
    return (await repositoryToken(owner, repo)).token;
  }

  /** The token the adapter's API calls use: the whole installation's, whatever the repository. */
  async function apiToken(owner: string, repo: string): Promise<CachedInstallationToken> {
    return mintInstallationToken(await resolveInstallationId(owner, repo), undefined);
  }

  /** `call` on `minted`, again while a 401 can still mean the token is too new. */
  async function onSpreadToken<T>(
    minted: CachedInstallationToken,
    call: (token: string) => Promise<T>
  ): Promise<T> {
    for (let retries = 0; ; retries++) {
      const ageMs = Date.now() - minted.mintedAtMs;
      try {
        return await call(minted.token);
      } catch (err) {
        if (!isUnauthorized(err) || ageMs >= TOKEN_SPREAD_MS || retries >= TOKEN_SPREAD_RETRIES)
          throw err;
        const delayMs = (retries + 1) * 1000;
        getLog().warn({ ageMs, delayMs }, 'github_auth.new_token_retrying');
        await sleep(delayMs);
      }
    }
  }

  type MintToken = (owner: string, repo: string) => Promise<CachedInstallationToken>;
  type TokenCall<T> = (token: string) => Promise<T>;

  /** `call` on `mint`'s token, and once more on a new one when a 401 says the first is dead. */
  async function onFreshToken<T>(
    mint: MintToken,
    owner: string,
    repo: string,
    call: TokenCall<T>
  ): Promise<T> {
    const minted = await mint(owner, repo);
    try {
      return await onSpreadToken(minted, call);
    } catch (err) {
      if (!isUnauthorized(err)) throw err;
      evictRepo(owner, repo);
    }
    const fresh = await mint(owner, repo);
    try {
      return await onSpreadToken(fresh, call);
    } catch (err) {
      // No third attempt. A distinct event, so a dead App or token is found in the log.
      getLog().error({ err, owner, repo }, 'github_auth.token_refresh_retry_failed');
      throw err;
    }
  }

  function primeInstallationLookup(owner: string, repo: string, installationId: number): void {
    lookupCache.set(lookupKey(owner, repo), { installationId, cachedAt: Date.now() });
    getLog().debug({ owner, repo, installationId }, 'github_auth.install_lookup_primed');
  }

  /**
   * Forget everything a 401 may have outdated for the repository: its installation id and every
   * token of that installation, and the fixed installation's tokens when one is configured.
   */
  function evictRepo(owner: string, repo: string): void {
    const key = lookupKey(owner, repo);
    const lookup = lookupCache.get(key);
    if (lookup) {
      tokenCache.delete(lookup.installationId);
      lookupCache.delete(key);
      getLog().info(
        { owner, repo, installationId: lookup.installationId },
        'github_auth.repo_cache_evicted_on_401'
      );
    }
    // API clients use the fixed installation even when repository tokens
    // resolve to a different installation.
    if (config.defaultInstallationId) {
      tokenCache.delete(config.defaultInstallationId);
      getLog().info(
        { owner, repo, installationId: config.defaultInstallationId },
        'github_auth.default_install_token_evicted_on_401'
      );
    }
  }

  return {
    slug: config.slug,
    getInstallationToken,
    getProjectToken,
    withApiToken: <T>(owner: string, repo: string, call: TokenCall<T>): Promise<T> =>
      onFreshToken(apiToken, owner, repo, call),
    withRepositoryToken: <T>(owner: string, repo: string, call: TokenCall<T>): Promise<T> =>
      onFreshToken(repositoryToken, owner, repo, call),
    primeInstallationLookup,
  };
}
