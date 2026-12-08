/**
 * GitHub App auth provider factory.
 *
 * Three caches — two visible, one hidden inside `@octokit/auth-app`:
 *   1. lookupCache:  `owner/repo → installationId` (1h TTL; evicted on 401 via
 *      invalidateRepo so an App reinstall — which assigns a NEW installation
 *      id — doesn't lock us into the stale id for the full hour). An expired
 *      entry still serves as fallback when the re-lookup fails with a 5xx or
 *      network error.
 *   2. tokenCache:   `installationId → repository set → CachedInstallationToken`
 *      (1h GitHub TTL, we refresh 5min before expiry on access). Used for run
 *      tokens, clone credentials and the /internal/git-credential endpoint.
 *      Keyed by installation first so a 401 evicts every set at once.
 *   3. octokitCache: `installationId → Octokit` (memoisation, no TTL). Each
 *      Octokit holds its OWN private `createAppAuth` token state, opaque to
 *      us. THIS is the load-bearing reason invalidateToken / invalidateRepo
 *      must `octokitCache.delete(id)` — without it the "fresh" Octokit handed
 *      to the retry path keeps serving the dead token from the SDK's hidden
 *      cache, and our visible cache evictions are pointless. (See PR #1788
 *      CodeRabbit comment "401 recovery doesn't invalidate the cached
 *      installation Octokit.")
 *
 * No background timers — refresh-on-access only. The cache lookup itself
 * decides whether to issue a new token; no setInterval, no leaked handles,
 * survives process suspend/resume cleanly.
 *
 * 401 handling: `invalidateRepo(owner, repo)` evicts ALL THREE caches for
 * that repo. The adapter wraps its Octokit calls in a single-retry helper
 * that calls this and re-resolves, so the auth module stays purely
 * cache-aware rather than retry-aware.
 */
import { Octokit } from '@octokit/rest';
import { createAppAuth } from '@octokit/auth-app';
import { createLogger } from '@archon/paths';
import { registerSecret } from '@archon/paths/credential-redaction';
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
 * A GitHub 5xx or a failure with no HTTP status (network error) can clear on
 * its own. 4xx cannot: 404 means the App is not installed and 401 means the
 * credential is dead, so those must surface instead of being retried or
 * papered over with cached state.
 */
function isTransientGitHubError(err: unknown): boolean {
  const status = (err as { status?: number }).status;
  return status === undefined || status >= 500;
}

async function withTransientRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (const delayMs of TRANSIENT_RETRY_DELAYS_MS) {
    try {
      return await fn();
    } catch (err) {
      if (!isTransientGitHubError(err)) throw err;
      getLog().warn(
        { err, status: (err as { status?: number }).status, delayMs },
        'github_auth.request_retrying'
      );
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
  return fn();
}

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
  tokenReach: TokenReachResolver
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

  // App-level Octokit (uses JWT). Used for `/repos/{owner}/{repo}/installation`
  // lookups and for issuing installation access tokens.
  const appOctokit = new Octokit({
    baseUrl: config.apiBaseUrl,
    authStrategy: createAppAuth,
    auth: { appId: config.appId, privateKey: config.privateKey },
  });

  const tokenCache = new Map<number, Map<string, CachedInstallationToken>>();
  const lookupCache = new Map<string, RepoLookup>();
  const octokitCache = new Map<number, Octokit>();

  async function lookupInstallationId(owner: string, repo: string): Promise<number> {
    const key = lookupKey(owner, repo);
    const cached = lookupCache.get(key);
    if (cached && Date.now() - cached.cachedAt < LOOKUP_CACHE_TTL_MS) {
      return cached.installationId;
    }
    getLog().debug({ owner, repo }, 'github_auth.install_lookup_started');
    const lookup = (): Promise<{ data: { id: number } }> =>
      appOctokit.request('GET /repos/{owner}/{repo}/installation', { owner, repo });
    try {
      // With an expired entry in hand, a failed lookup falls back to it below,
      // so retrying would only delay every caller for the length of an outage.
      const res = cached ? await lookup() : await withTransientRetry(lookup);
      const installationId = res.data.id;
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
  ): Promise<string> {
    const scopeKey = repositories ? repositories.join(',') : INSTALLATION_SCOPE;
    let byScope = tokenCache.get(installationId);
    const cached = byScope?.get(scopeKey);
    if (cached && Date.now() + REFRESH_BUFFER_MS < cached.expiresAtMs) {
      return cached.token;
    }
    getLog().debug({ installationId, repositories }, 'github_auth.token_resolve_started');
    try {
      const res = await withTransientRetry(() =>
        appOctokit.request('POST /app/installations/{installation_id}/access_tokens', {
          installation_id: installationId,
          ...(repositories ? { repositories: [...repositories] } : {}),
        })
      );
      const token = res.data.token;
      registerSecret(token);
      const expiresAtMs = new Date(res.data.expires_at).getTime();
      if (!byScope) {
        byScope = new Map();
        tokenCache.set(installationId, byScope);
      }
      byScope.set(scopeKey, { token, expiresAtMs });
      getLog().info(
        { installationId, repositories, expiresAtMs },
        'github_auth.token_resolve_completed'
      );
      return token;
    } catch (err) {
      // Surface the installationId in logs — without this the upstream
      // handler only sees "401 from Octokit" with no link back to which
      // installation died.
      getLog().error(
        { err, installationId, repositories, status: (err as { status?: number }).status },
        'github_auth.token_resolve_failed'
      );
      throw err;
    }
  }

  async function getProjectToken(
    project: TokenProject,
    requested: GitHubRepositoryRef
  ): Promise<string> {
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

  function getInstallationToken(owner: string, repo: string): Promise<string> {
    return getProjectToken({ kind: 'repository', owner, repo }, { owner, repo });
  }

  async function getOctokitForInstallation(owner: string, repo: string): Promise<Octokit> {
    const installationId = await resolveInstallationId(owner, repo);
    let octokit = octokitCache.get(installationId);
    if (!octokit) {
      // Each per-installation Octokit drives `createAppAuth` internally so its
      // requests carry installation-scoped tokens and auto-refresh on expiry
      // within the SDK. We still cache tokens explicitly above for the clone
      // path + credential-helper endpoint, which need the raw token string.
      octokit = new Octokit({
        baseUrl: config.apiBaseUrl,
        authStrategy: createAppAuth,
        auth: {
          appId: config.appId,
          privateKey: config.privateKey,
          installationId,
        },
      });
      octokitCache.set(installationId, octokit);
    }
    return octokit;
  }

  function primeInstallationLookup(owner: string, repo: string, installationId: number): void {
    lookupCache.set(lookupKey(owner, repo), { installationId, cachedAt: Date.now() });
    getLog().debug({ owner, repo, installationId }, 'github_auth.install_lookup_primed');
  }

  function invalidateToken(installationId: number): void {
    tokenCache.delete(installationId);
    // Also drop the cached per-installation Octokit. createAppAuth maintains
    // its OWN internal token state inside each Octokit; if we kept the same
    // Octokit instance after a 401 it could keep serving the dead token from
    // its private cache even though our tokenCache is empty. Forcing a
    // fresh Octokit on the next call rebuilds the auth strategy from
    // scratch and lets it issue a new installation access token.
    octokitCache.delete(installationId);
    // Cascade: drop any owner/repo lookups pointing at this dead id so the
    // next call re-resolves via GET /repos/.../installation instead of
    // serving the stale id from cache. Matters when an App is uninstalled +
    // reinstalled — the reinstall gets a NEW id, but the old lookupCache
    // entry would map to the old (now-dead) id until 1h TTL expiry.
    for (const [key, entry] of lookupCache) {
      if (entry.installationId === installationId) {
        lookupCache.delete(key);
      }
    }
    getLog().info({ installationId }, 'github_auth.token_cache_evicted_on_401');
  }

  function invalidateRepo(owner: string, repo: string): void {
    const key = lookupKey(owner, repo);
    const lookup = lookupCache.get(key);
    if (lookup) {
      tokenCache.delete(lookup.installationId);
      octokitCache.delete(lookup.installationId);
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
      octokitCache.delete(config.defaultInstallationId);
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
    getOctokitForInstallation,
    resolveInstallationId,
    primeInstallationLookup,
    invalidateToken,
    invalidateRepo,
  };
}
