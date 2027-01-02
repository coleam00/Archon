/**
 * Public type surface for the GitHub App auth module.
 *
 * The adapter consumes IGitHubAppAuthProvider; everything else here is internal
 * to packages/core/src/github-auth/.
 */
import type { GitHubTokenProject } from '@archon/workflows/run-git-credential-binding';

/**
 * Configuration for the GitHub App auth provider, sourced from env at host
 * bootstrap. `privateKey` is the PEM contents (not a filesystem path) — the
 * resolution from env (inline PEM vs. file path) happens in `private-key.ts`
 * before this config reaches the factory.
 */
export interface GitHubAppConfig {
  appId: string;
  privateKey: string;
  /**
   * Optional fixed installation for adapter API clients. Repository-token
   * requests still resolve the repository installation to verify App access.
   */
  defaultInstallationId?: number;
  /** App slug (e.g. "archon"); used to derive the bot login `<slug>[bot]` for self-filter. */
  slug: string;
  /** REST API root the App's clients call: `https://api.github.com` or `<GITHUB_URL>/api/v3`. */
  apiBaseUrl: string;
}

/** A GitHub repository by owner and name. */
export interface GitHubRepositoryRef {
  owner: string;
  repo: string;
}

/** One repository, or every repository an owner's installation can reach (`owner/*`). */
export type TokenReachEntry =
  ({ kind: 'repository' } & GitHubRepositoryRef) | { kind: 'owner'; owner: string };

/**
 * What a repository's installation token may reach besides the repository itself. Entries
 * in another installation are left out of the token; git reaches them through the
 * credential helper, which asks per repository.
 */
export type TokenReach = readonly TokenReachEntry[];

/** The project a token is minted for; owned by the run credential binding. */
export type TokenProject = GitHubTokenProject;

/**
 * Resolves the {@link TokenReach} configured for a project by its key (`owner/repo` or
 * `_folder/<slug>`, see `tokenProjectKey`); read on every mint.
 */
export type TokenReachResolver = (projectKey: string) => Promise<TokenReach>;

/** A cached installation token with its absolute expiry timestamp (ms epoch). */
export interface CachedInstallationToken {
  token: string;
  /** When GitHub issued it (ms epoch): for a few seconds, a 401 can mean it is too new. */
  mintedAtMs: number;
  /** Absolute expiry timestamp in milliseconds since epoch (suffix indicates unit). */
  expiresAtMs: number;
}

/**
 * Public provider surface consumed by GitHubAdapter, the workflow subprocess
 * env injection, and the credential-helper endpoint.
 */
export interface IGitHubAppAuthProvider {
  /** The app slug (e.g. "archon"); enables `<slug>[bot]` self-filter in App mode. */
  readonly slug: string;

  /**
   * Resolve a fresh token for (owner, repo): an installation token from the repository's
   * installation, limited to the repositories its {@link TokenReach} names in that
   * installation. Cached per installation and repository set; refreshed 5min before expiry.
   */
  getInstallationToken(owner: string, repo: string): Promise<string>;

  /**
   * Resolve a token for `requested` on behalf of `project`: the requested repository's
   * installation token, limited to the repositories of the project's {@link TokenReach} in
   * that installation, or the whole installation when the reach names its owner as
   * `owner/*`. Throws `OutsideTokenReachError` when the reach does not cover `requested`.
   * `getInstallationToken(owner, repo)` is this with the repository as its own project.
   */
  getProjectToken(project: TokenProject, requested: GitHubRepositoryRef): Promise<string>;

  /**
   * Run one GitHub API call for (owner, repo) on its installation's token: the fixed installation
   * when one is configured, else the repository's own. `call` throws the `GitHubError` of a
   * refusal. A 401 on a token GitHub has only just issued is tried again for a few seconds; any
   * other 401 leads to one new token and one more try, never more.
   */
  withApiToken<T>(owner: string, repo: string, call: (token: string) => Promise<T>): Promise<T>;

  /**
   * `withApiToken` on the token `getInstallationToken` gives, so the call reaches only the
   * repository and what its {@link TokenReach} names, never the whole installation by default.
   */
  withRepositoryToken<T>(
    owner: string,
    repo: string,
    call: (token: string) => Promise<T>
  ): Promise<T>;

  /**
   * Prime the lookup cache from a webhook payload (which carries
   * `installation.id`) — saves one HTTP round trip on inbound events.
   */
  primeInstallationLookup(owner: string, repo: string, installationId: number): void;
}
